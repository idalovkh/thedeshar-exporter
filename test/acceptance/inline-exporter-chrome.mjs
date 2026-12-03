import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { resumeCollectionFixture } from './resume-collection-fixture.mjs';
import { mediaBytes, mediaPermissionHook, mediaUrl, startMediaServer, verifyMediaPermission } from './inline-media-permission.mjs';

const output = path.resolve(process.argv[2] || '');
const source = path.resolve(process.argv[3] || fileURLToPath(new URL('../..', import.meta.url)));
const interruption = process.argv[4] || 'stop';
const omissionCase = process.argv[5] === 'media-omission';
const mediaCase = omissionCase || process.argv[5] === 'media-permission';
const localeCase = mediaCase ? undefined : process.argv[5];
assert.ok(output.startsWith('/private/tmp/') && process.argv.length >= 3 && process.argv.length <= 6 &&
  ['stop', 'restart-worker'].includes(interruption) && (!localeCase || /^(?:en-US|ru-RU)\/(?:en|en-unit|ru)$/.test(localeCase)),
  'Usage: node test/acceptance/inline-exporter-chrome.mjs /private/tmp/OUTPUT [SOURCE_DIRECTORY] [stop|restart-worker] [BROWSER_LOCALE/PAGE_VARIANT|media-permission|media-omission]');
const [browserLocale, pageVariant] = localeCase?.split('/') || [];
const unitLabels = pageVariant === 'en-unit';
const pageLanguage = unitLabels ? 'en' : pageVariant;
await mkdir(output, { mode: 0o700 });
const temporary = await mkdtemp(path.join(tmpdir(), 'thedeshar-inline-exporter-'));
const fixture = resumeCollectionFixture('resume-confirmed', { pageLanguage, unitLabels, mediaUrl: mediaCase ? mediaUrl : undefined, missingImage: omissionCase });
const inlineHost = 'material-exporter-inline';
const blockedBook = fixture.fixtureBook.replace('/book/71/', '/book/72/');
const scenario = { ...fixture.scenario };
const heldRequests = [];
const documentRequests = [];
const workerVersions = new Map();
const launches = [];
const visitedPages = [];
const browserErrors = [];
const report = { complete: false, checks: [], source, interruption, limitations: [
  'The test uses intercepted source responses and an isolated profile. Production books and user profiles are not used.',
  'The temporary extension exposes the toolbar callback and observes the options passed to the real browser download API. Panel buttons receive actual Chrome pointer input.',
  'Chrome DevTools approves browser-managed downloads into the test directory. It can replace the suggested name with a Blob-derived name on disk.',
] };
if (localeCase) report.locale = { browserLocale, pageLanguage };
if (mediaCase) report.limitations.push('The exact fixture host grant is simulated at the chrome.permissions API in the temporary worker. Chrome fetches synthetic media over HTTPS from a loopback server.');
let chrome, cdp, sourceSession, workerSession, stderr = '';
let sourceTabId, media;
let interceptionError;

function connect(child) {
  let sequence = 0, buffer = '';
  const pending = new Map(), handlers = new Map();
  const stopped = error => {
    for (const { reject, timer } of pending.values()) { clearTimeout(timer); reject(error); }
    pending.clear();
  };
  child.stdio[4].setEncoding('utf8').on('data', chunk => {
    buffer += chunk;
    for (let end = buffer.indexOf('\0'); end >= 0; end = buffer.indexOf('\0')) {
      const frame = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (!frame.id) { handlers.get(frame.method)?.(frame.params, frame.sessionId); continue; }
      const call = pending.get(frame.id);
      if (!call) continue;
      pending.delete(frame.id);
      clearTimeout(call.timer);
      if (frame.error) call.reject(Error(`${call.method}: ${frame.error.message}`));
      else call.resolve(frame.result);
    }
  });
  child.stdio[3].on('error', stopped);
  child.once('error', stopped);
  child.once('exit', () => stopped(Error('Isolated Chrome stopped')));
  return {
    on: (method, handler) => handlers.set(method, handler),
    call: (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => { pending.delete(id); reject(Error(`${method}: timed out`)); }, 20_000);
      pending.set(id, { method, resolve, reject, timer });
      child.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    }),
  };
}

async function until(check, message, timeoutMs = 15_000) {
  const expires = performance.now() + timeoutMs;
  while (performance.now() < expires) {
    if (interceptionError) throw interceptionError;
    try { const value = await check(); if (value) return value; }
    catch (error) {
      if (!/Execution context was destroyed|Cannot find context|Cannot find node/.test(error.message)) throw error;
    }
    await wait(50);
  }
  throw Error(message);
}

async function evaluate(sessionId, expression) {
  const value = await cdp.call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
  if (value.exceptionDetails) throw Error(value.exceptionDetails.exception?.description || value.exceptionDetails.text);
  return value.result.value;
}

async function pageTargets() {
  return (await cdp.call('Target.getTargets')).targetInfos.filter(target => target.type === 'page');
}

async function currentDownload(sourceTabId) {
  return evaluate(workerSession, `(async () => {
    const all = await chrome.storage.session.get(null);
    const binding = all['inline-exporter:${sourceTabId}'];
    const job = all['book-download:' + binding?.workspaceId];
    const [file] = job?.downloadId ? await chrome.downloads.search({ id: job.downloadId }) : [];
    return { job, file };
  })()`);
}

async function downloaded(sourceTabId, priorJobId) {
  const file = await until(async () => {
    assert.equal(launches.filter(target => target.type === 'page').length, 1, 'The download action opened another tab');
    const { job, file } = await currentDownload(sourceTabId);
    if (!job || job.id === priorJobId) return false;
    assert.ok(!['error', 'cancelled'].includes(job.view.status), job.view.detail || 'The download stopped');
    if (!file || file.state === 'in_progress') return false;
    assert.equal(file.state, 'complete', job?.view?.detail || 'Chrome interrupted the download');
    return file.filename;
  }, 'Chrome did not complete the download');
  // Chrome may derive a name from the Blob URL when DevTools supplies the save target.
  assert.equal(path.dirname(file), output);
  return file;
}

async function verifyArchive(filename) {
  const verifier = [
    'import base64, json, sys, zipfile',
    'with zipfile.ZipFile(sys.argv[1]) as archive:',
    ' assert archive.testzip() is None, "Invalid ZIP CRC"',
    ' manifest = json.loads(archive.read("manifest.json"))',
    ' assert manifest["format"] == "thedeshar-material-capture"',
    ' collection = json.loads(archive.read("collection.json"))',
    ' assert collection["status"] == "finished" and collection["rootUrl"] == sys.argv[2]',
    ' pages = manifest["inventory"]["pages"]',
    ' sections = {section["url"]: section for section in json.loads(sys.argv[3])}',
    ' assert all([page["url"] for page in pages].count(url) == 1 for url in [sys.argv[2], *sections]), pages',
    ' assert all(item["file"] in archive.namelist() for item in pages + manifest["inventory"]["responses"])',
    ' for url, section in sections.items():',
    '  assert any(item.get("url") == url and item["kind"] == section["kind"] and item["status"] == "visited" for item in collection["items"]), section',
    ' answers = {}',
    ' for item in manifest["inventory"]["responses"]:',
    '  section = sections.get(item.get("pageUrl"))',
    '  if not section: continue',
    '  capture = json.loads(archive.read(item["file"]))',
    '  value = capture.get("data", {}).get("Value", {})',
    '  if not isinstance(value,dict) or value.get("SectionId") != section["id"]: continue',
    '  answers.setdefault(value["SectionId"], []).extend(json.loads(row["JsonData"])["correctAnswers"][0] for row in value["Items"])',
    ' assert answers == {section["id"]: [section["answer"]] for section in sections.values()}, answers',
    ' result = {"entries": len(archive.namelist()), "answers": answers, "crcValid": True}',
    ' media = json.loads(sys.argv[4])',
    ' if media:',
    '  asset, = [asset for asset in manifest["inventory"]["assets"] if asset["url"] == media["url"]]',
    '  assert manifest["counts"]["downloadedAssets"] == 1 and manifest["completeness"]["missingAssets"] == int(media["omission"]), manifest["counts"]',
    '  assert archive.read(asset["file"]) == base64.b64decode(media["bytes"]), asset',
    '  result["media"] = {"file": asset["file"], "bytes": archive.getinfo(asset["file"]).file_size}',
    ' print(json.dumps(result))',
  ].join('\n');
  const { stdout } = await promisify(execFile)(process.env.PYTHON_PATH || 'python3', ['-c', verifier, filename, fixture.fixtureBook,
    JSON.stringify(fixture.expectedSections), JSON.stringify(mediaCase ? { url: mediaUrl, omission: omissionCase, bytes: mediaBytes.toString('base64') } : null)]);
  return JSON.parse(stdout);
}

async function screenshot(name) {
  const { data } = await cdp.call('Page.captureScreenshot', { format: 'png' }, sourceSession);
  await writeFile(path.join(output, name), Buffer.from(data, 'base64'));
}

async function downloadIdle(button) {
  await until(async () => Boolean(await clickable(button)) &&
    !await clickable('inline-exporter-download-progress') && !await clickable('inline-exporter-cancel-download'),
  'Download controls did not reset after saving');
  await until(async () => await evaluate(workerSession, `(async () =>
    (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length === 0)()`),
  'Download left a live offscreen extension document');
}

async function attachWorker(scriptUrl) {
  const target = await until(async () => (await cdp.call('Target.getTargets')).targetInfos.find(target =>
    target.type === 'service_worker' && target.url === scriptUrl), 'Shipping worker did not start');
  ({ sessionId: workerSession } = await cdp.call('Target.attachToTarget', { targetId: target.targetId, flatten: true }));
  await until(() => evaluate(workerSession, `typeof globalThis.chrome?.tabs?.query === 'function' &&
    typeof globalThis.__inlineAcceptanceAction === 'function'`), 'Toolbar listener is unavailable');
}

function findById(node, id) {
  if (node.attributes?.some((attribute, index) => index % 2 === 0 && attribute === 'id' && node.attributes[index + 1] === id)) return node;
  for (const child of [...(node.children || []), ...(node.shadowRoots || [])]) {
    const match = findById(child, id);
    if (match) return match;
  }
}

async function nodeById(id, sessionId = sourceSession) {
  const { root } = await cdp.call('DOM.getDocument', { depth: -1, pierce: true }, sessionId);
  return findById(root, id);
}

async function clickable(id, sessionId = sourceSession) {
  const node = await nodeById(id, sessionId);
  if (!node || node.attributes?.some((attribute, index) => index % 2 === 0 && ['disabled', 'hidden'].includes(attribute))) return false;
  try {
    const { model } = await cdp.call('DOM.getBoxModel', { nodeId: node.nodeId }, sessionId);
    return model.width && model.height ? model.content : false;
  } catch (error) {
    if (/Could not compute box model|Could not find node/.test(error.message)) return false;
    throw error;
  }
}

async function click(id, sessionId = sourceSession) {
  const box = await until(async () => {
    if (!await clickable(id, sessionId)) return false;
    const node = await nodeById(id, sessionId);
    if (!node) return false;
    await cdp.call('DOM.scrollIntoViewIfNeeded', { nodeId: node.nodeId }, sessionId);
    return clickable(id, sessionId);
  }, `Button ${id} was not clickable`);
  const x = (box[0] + box[2] + box[4] + box[6]) / 4;
  const y = (box[1] + box[3] + box[5] + box[7]) / 4;
  await cdp.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, sessionId);
  await cdp.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, sessionId);
}

const widths = () => evaluate(sourceSession, `({viewport:innerWidth, root:document.documentElement.clientWidth,
  book:document.querySelector('#fixture').getBoundingClientRect().width})`);

try {
  const extension = path.join(temporary, 'extension');
  await mkdir(extension);
  for (const name of ['src', 'manifest.json']) await cp(path.join(source, name), path.join(extension, name), { recursive: true });
  for (const name of ['offscreen.html', 'exporter.html']) {
    await cp(path.join(source, name), path.join(extension, name)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
  const manifest = JSON.parse(await readFile(path.join(extension, 'manifest.json'), 'utf8'));
  report.extensionVersion = manifest.version;
  const background = path.join(extension, manifest.background.service_worker);
  const shipping = await readFile(background, 'utf8');
  const registration = 'chrome.action.onClicked.addListener(';
  assert.equal(shipping.split(registration).length, 2, 'Expected one toolbar action registration');
  await writeFile(background, shipping.replace(registration, 'captureInlineAcceptanceAction(') + `
function captureInlineAcceptanceAction(listener) {
  globalThis.__inlineAcceptanceAction = listener;
  chrome.action.onClicked.addListener(listener);
}
globalThis.__inlineAcceptanceSaveOptions = [];
if (chrome.downloads?.download) {
  const saveFile = chrome.downloads.download.bind(chrome.downloads);
  chrome.downloads.download = options => {
    globalThis.__inlineAcceptanceSaveOptions.push({ filename: options.filename, saveAs: options.saveAs });
    return saveFile(options);
  };
}
${mediaCase ? mediaPermissionHook : ''}
`);

  if (mediaCase) media = await startMediaServer(temporary);
  chrome = spawn(process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
    '--headless=new', '--user-data-dir=' + path.join(temporary, 'profile'), '--remote-debugging-pipe',
    '--enable-unsafe-extension-debugging', '--no-first-run', '--disable-background-networking', '--disable-component-update',
    '--no-proxy-server', ...(media?.chromeArgs || ['--host-resolver-rules=MAP * ~NOTFOUND']), 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  chrome.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-16384); });
  cdp = connect(chrome);
  const chromeVersion = await cdp.call('Browser.getVersion');
  report.chrome = chromeVersion.product;
  cdp.on('Target.targetCreated', ({ targetInfo }) => launches.push(targetInfo));
  cdp.on('Target.targetInfoChanged', ({ targetInfo }) => { if (targetInfo.type === 'page') visitedPages.push(targetInfo.url); });
  await cdp.call('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: output });
  await cdp.call('Target.setDiscoverTargets', { discover: true });
  const { id } = await cdp.call('Extensions.loadUnpacked', { path: extension });
  const workerUrl = `chrome-extension://${id}/${manifest.background.service_worker}`;
  await attachWorker(workerUrl);
  const [sourcePage] = await pageTargets();
  assert.ok(sourcePage, 'Isolated Chrome did not open its initial tab');
  ({ sessionId: sourceSession } = await cdp.call('Target.attachToTarget', { targetId: sourcePage.targetId, flatten: true }));
  if (browserLocale) {
    await cdp.call('Emulation.setUserAgentOverride', { userAgent: chromeVersion.userAgent, acceptLanguage: browserLocale }, sourceSession);
    await cdp.call('Emulation.setLocaleOverride', { locale: browserLocale.replace('-', '_') }, sourceSession);
  }
  await cdp.call('DOM.enable', {}, sourceSession);
  cdp.on('Runtime.exceptionThrown', ({ exceptionDetails }) => browserErrors.push(exceptionDetails.exception?.description || exceptionDetails.text));
  await cdp.call('Runtime.enable', {}, sourceSession);
  cdp.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
    for (const version of versions) workerVersions.set(version.versionId, version);
  });
  await cdp.call('ServiceWorker.enable', {}, sourceSession);
  cdp.on('Fetch.requestPaused', (request, session) => {
    if (session !== sourceSession) return;
    void (async () => {
      const url = new URL(request.request.url);
      if (url.origin !== fixture.fixtureOrigin) {
        await cdp.call('Fetch.failRequest', { requestId: request.requestId, errorReason: 'BlockedByClient' }, session);
        return;
      }
      const payload = fixture.fixtureJSON(url.pathname, scenario);
      if (payload && fixture.deferJSON(url.pathname, scenario)) { heldRequests.push(request.requestId); return; }
      const isDocument = request.resourceType === 'Document';
      if (isDocument) documentRequests.push(url.href);
      if (localeCase && isDocument && url.href === fixture.fixtureBook && !report.locale.acceptLanguage) {
        report.locale.acceptLanguage = new Headers(request.request.headers).get('Accept-Language');
      }
      let body = payload ? JSON.stringify(payload) : isDocument ? fixture.fixtureHTML() : '';
      if (url.href === blockedBook) body = body.replace('open_lesson-desc', 'unrelated-control');
      await cdp.call('Fetch.fulfillRequest', { requestId: request.requestId, responseCode: body ? 200 : 204,
        responseHeaders: [{ name: 'Content-Type', value: payload ? 'application/json' : 'text/html; charset=utf-8' }],
        body: Buffer.from(body).toString('base64') }, session);
    })().catch(error => { interceptionError = error; });
  });
  await cdp.call('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sourceSession);
  await cdp.call('Page.navigate', { url: fixture.fixtureBook }, sourceSession);
  await until(() => evaluate(sourceSession, `document.readyState === 'complete' && Boolean(document.querySelector('.unit_li'))`),
    'Synthetic book did not load');
  if (localeCase) {
    const observed = await evaluate(sourceSession, `({ navigator: navigator.language, intl: Intl.DateTimeFormat().resolvedOptions().locale,
      page: document.documentElement.lang, lessonLabel: document.querySelector('.open_lesson-desc').innerText,
      hasLessonId: Boolean(document.querySelector('.unit_li [data-lesson-id],.unit_li[data-lesson-id],.unit_li a[href]')) })`);
    report.locale.observed = observed;
    assert.equal(observed.navigator, browserLocale);
    assert.equal(observed.intl, browserLocale);
    assert.equal(observed.page, pageLanguage);
    assert.equal(report.locale.acceptLanguage?.split(',')[0], browserLocale);
    assert.equal(observed.lessonLabel, unitLabels ? 'Open a unit' : pageLanguage === 'en' ? 'Open lesson' : 'Открыть урок');
    assert.equal(observed.hasLessonId, pageLanguage !== 'en', 'English fixture must exercise a legacy lesson card without an ID');
    report.checks.push('browser content locale and source HTML language match independent overrides');
  }
  sourceTabId = await evaluate(workerSession, `(async () => (await chrome.tabs.query({})).find(tab => tab.url === ${JSON.stringify(fixture.fixtureBook)}).id)()`);
  const before = await widths();
  assert.equal(await nodeById(inlineHost), undefined, 'The overlay must start closed');
  await evaluate(workerSession, `(async () => { await globalThis.__inlineAcceptanceAction(await chrome.tabs.get(${sourceTabId})); })()`);
  await until(() => nodeById(inlineHost), 'Shipping toolbar action did not mount the inline panel');
  await until(() => clickable('inline-exporter-start'), 'Mounted inline panel did not offer collection start');
  await screenshot('ready.png');
  assert.deepEqual(await widths(), before, 'Opening the overlay changes the book layout');
  assert.equal((await pageTargets()).length, 1, 'Toolbar action created another tab');
  await click('inline-exporter-collapse');
  await until(() => clickable('inline-exporter-expand'), 'Compact indicator did not become visible');
  await click('inline-exporter-expand');
  report.checks.push('toolbar opens a collapsible panel in the single book tab without changing its width');

  await evaluate(sourceSession, `(() => {
    const frame = document.createElement('iframe');
    frame.src = ${JSON.stringify(fixture.fixtureBook + '?nested=1')};
    frame.hidden = true;
    document.body.append(frame);
    return true;
  })()`);
  const childFrame = await until(() => evaluate(workerSession, `(async () => (await chrome.webNavigation.getAllFrames({ tabId: ${sourceTabId} }))
    .find(frame => frame.frameId !== 0 && frame.url.endsWith('?nested=1')))()`), 'Synthetic nested frame did not load');
  const [nested] = await evaluate(workerSession, `(async () => {
    const key = 'inline-exporter:${sourceTabId}';
    const { workspaceId } = (await chrome.storage.session.get(key))[key];
    return chrome.scripting.executeScript({
      target: { tabId: ${sourceTabId}, frameIds: [${childFrame.frameId}] },
      args: [workspaceId],
      func: async workspaceId => {
        try { return (await chrome.runtime.sendMessage({ type: 'INLINE_EXPORT_START', mode: 'new', workspaceId }))?.ok === true; }
        catch { return false; }
      },
    });
  })()`);
  assert.equal(nested.result, false, 'A child frame was authorized to start the collection');
  await evaluate(sourceSession, 'document.querySelector("iframe").remove(); true');
  report.checks.push('an extension message sent from a nested source frame cannot start the collector');

  await click('inline-exporter-start');
  await until(() => heldRequests.length, 'Collector never reached the deferred second section');
  const currentDocument = await evaluate(sourceSession, 'location.href');
  assert.match(currentDocument, /\/section\/10$/);
  if (unitLabels) {
    const homework = await evaluate(sourceSession, `(() => {
      const button = document.querySelector('.lesson-viewer-section-right_additional');
      return { label: button.innerText, href: button.getAttribute('href'), hasLink: Boolean(button.querySelector('a[href]')) };
    })()`);
    assert.deepEqual(homework, { label: 'Exercises for homework', href: null, hasLink: false });
    report.locale.observed.homework = homework;
  }
  assert.ok(documentRequests.filter(url => url === fixture.fixtureBook).length >= 2, 'Collector did not perform its guarded full reload');
  assert.ok(documentRequests.includes(fixture.fixtureSection), 'First lesson did not replace the document');
  assert.equal((await pageTargets()).length, 1, 'The active collector spawned a control tab');
  await until(() => clickable('inline-exporter-stop'), 'Overlay did not remount with running collection controls');
  await until(() => clickable('inline-exporter-diagnostics'), 'Active collection did not offer diagnostics');
  await screenshot('collecting.png');
  report.checks.push('overlay remounts during a real document reload');
  if (interruption === 'restart-worker') {
    await evaluate(workerSession, 'globalThis.__inlineAcceptanceRestartMarker = true');
    const version = await until(() => [...workerVersions.values()].find(candidate =>
      candidate.scriptURL === workerUrl && candidate.runningStatus === 'running'), 'Chrome did not expose the running worker version');
    await cdp.call('ServiceWorker.stopWorker', { versionId: version.versionId }, sourceSession);
    await until(() => clickable('inline-exporter-resume'), 'Worker restart did not expose the retained checkpoint');
    await attachWorker(workerUrl);
    assert.equal(await evaluate(workerSession, 'globalThis.__inlineAcceptanceRestartMarker === undefined'), true,
      'The service worker was not restarted');
    report.checks.push('terminating the worker leaves a resumable checkpoint');
  } else {
    await click('inline-exporter-stop');
    await until(() => clickable('inline-exporter-resume'), 'Stopping did not retain a resumable checkpoint');
    report.checks.push('a trusted click stops the collection with a resumable checkpoint');
  }

  scenario.resumePhase = 'resuming';
  for (const requestId of heldRequests.splice(0)) {
    await cdp.call('Fetch.failRequest', { requestId, errorReason: 'Aborted' }, sourceSession).catch(() => {});
  }
  await click('inline-exporter-resume');
  await until(() => clickable('inline-exporter-zip'), 'Inline resume did not finish and offer ZIP', 25_000);
  assert.equal((await pageTargets()).length, 1, 'Resuming or finishing the collection opened another tab');
  report.checks.push('resume from the last checkpoint finishes with only the book tab open');

  await screenshot('finished.png');
  const documentsAtDownload = documentRequests.length;
  if (mediaCase) {
    report.mediaPermission = await verifyMediaPermission({ output, click, clickable, until,
      job: async () => (await currentDownload(sourceTabId)).job,
      worker: expression => evaluate(workerSession, expression),
      toolbar: () => evaluate(workerSession, `(async () => { await globalThis.__inlineAcceptanceAction(await chrome.tabs.get(${sourceTabId})); })()`),
    });
    report.mediaPermission.requests = media.requests;
    assert.deepEqual(media.requests, [], 'Media was requested before the authorized ZIP attempt');
    report.checks.push('ZIP requests the one missing media host and offers no partial download');
  }
  await cdp.call('Browser.setDownloadBehavior', { behavior: 'deny' });
  await click('inline-exporter-zip');
  const interrupted = await until(async () => {
    assert.equal(launches.filter(target => target.type === 'page').length, 1, 'The download action opened another tab');
    const { job } = await currentDownload(sourceTabId);
    return job?.kind === 'zip' && ['finished', 'error', 'cancelled'].includes(job.view.status) && job;
  }, 'Browser denial left the archive download in progress');
  assert.notEqual(interrupted.view.status, 'finished', 'Chrome reported success for a denied download');
  report.interrupted = interrupted.view;
  const interruptedFile = interrupted.downloadId && await evaluate(workerSession,
    `(async () => (await chrome.downloads.search({ id: ${interrupted.downloadId} }))[0])()`);
  assert.ok(interrupted.view.status === 'cancelled' || interruptedFile?.state === 'interrupted',
    `Chrome did not reach the denied download: ${interrupted.view.detail}`);
  await downloadIdle('inline-exporter-zip');
  assert.ok(!(await readdir(output)).some(name => name.endsWith('.zip')), 'Chrome wrote an archive after blocking the download');
  await screenshot('download-interrupted.png');
  await cdp.call('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: output });
  report.checks.push('browser download denial clears progress and releases the offscreen document for a retry');

  await click('inline-exporter-zip');
  const archive = await downloaded(sourceTabId, interrupted.id);
  report.archive = { file: archive, ...await verifyArchive(archive) };
  if (mediaCase) {
    assert.ok(media.requests.length > 0, 'The verified media file never reached the Chrome downloader');
    assert.equal(documentRequests.length, documentsAtDownload, 'Media permission and download re-opened the collected book');
    report.checks.push('permission allows saving the real media bytes from the already collected book');
  }
  await downloadIdle('inline-exporter-zip');
  if (omissionCase) {
    const zipJob = await currentDownload(sourceTabId);
    assert.match(zipJob.job.view.detail, /Пропущено 1 из 2 файлов/);
    await click('inline-exporter-omissions');
    const filename = await downloaded(sourceTabId, zipJob.job.id);
    const text = await readFile(filename, 'utf8');
    assert.match(text, /Пропущено 1 из 2 файлов/);
    assert.match(text, /missing-photo.jpg/);
    assert.ok(text.includes(fixture.fixtureSection));
    await downloadIdle('inline-exporter-omissions');
    report.checks.push('a missing photo is recorded in the verified ZIP and separate downloadable TXT');
  }
  await screenshot('zip-saved.png');
  report.checks.push(localeCase ? 'the localized book archive has valid CRCs, snapshots and authored answers for both sections and homework'
    : 'the in-page ZIP action saves an archive with valid CRCs and both original section answers');

  await cdp.call('Page.navigate', { url: blockedBook }, sourceSession);
  await until(() => evaluate(sourceSession, `document.readyState === 'complete' && location.href === ${JSON.stringify(blockedBook)}`),
    'The second book did not load');
  assert.equal(await nodeById(inlineHost), undefined, 'Panel followed the previous book to a different workspace');
  await evaluate(workerSession, `(async () => { await globalThis.__inlineAcceptanceAction(await chrome.tabs.get(${sourceTabId})); })()`);
  await until(() => clickable('inline-exporter-report'), 'The second book does not offer its report');
  await screenshot('blocked.png');
  await click('inline-exporter-report');
  const reportFile = await downloaded(sourceTabId);
  const diagnostic = JSON.parse(await readFile(reportFile, 'utf8'));
  assert.equal(diagnostic.book.rootUrl, blockedBook);
  assert.ok(diagnostic.events.some(event => event.reason === 'navigation_blocked'), 'Downloaded JSON is missing the book blocker');
  await downloadIdle('inline-exporter-report');
  report.diagnostic = reportFile;
  report.checks.push('another book receives its own panel and downloads its own problem report');
  const saveOptions = await evaluate(workerSession, 'globalThis.__inlineAcceptanceSaveOptions');
  const zipName = /^Resume fixture-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.zip$/;
  const reportName = /^exporter-problem-report-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/;
  const expectedNames = mediaCase ? [reportName, zipName, zipName, reportName] : [zipName, zipName, reportName];
  if (omissionCase) expectedNames.splice(-1, 0, /^exporter-skipped-files-.*\.txt$/);
  assert.equal(saveOptions.length, expectedNames.length);
  expectedNames.forEach((name, index) => assert.match(saveOptions[index].filename, name));
  assert.ok(saveOptions.every(options => options.saveAs === true), 'Each download must request the browser save dialog');
  report.saveOptions = saveOptions;
  report.checks.push('Chrome receives dated names based on the book title and report type for Save As');
  assert.deepEqual(launches.filter(target => target.type === 'page').map(target => target.targetId), [sourcePage.targetId],
    'A transient tab opened during collection or download');
  assert.deepEqual((await pageTargets()).map(target => target.targetId), [sourcePage.targetId]);
  assert.ok(visitedPages.every(url => !url.startsWith('chrome-extension://')), 'The book tab navigated to an extension page');
  report.checks.push('the book tab is the only page created throughout collection and both downloads');
  const optionsUrl = 'chrome-extension://' + id + '/' + manifest.options_page;
  const { targetId } = await cdp.call('Target.createTarget', { url: optionsUrl });
  const { sessionId: optionsSession } = await cdp.call('Target.attachToTarget', { targetId, flatten: true });
  const recovered = await until(() => evaluate(optionsSession, `(() => {
    const field = document.getElementById('report');
    const attempts = document.getElementById('attempts');
    if (!field?.value || attempts?.options.length < 2) return false;
    return JSON.parse(field.value);
  })()`), 'Independent diagnostics page did not load the saved attempts');
  assert.ok(recovered.runId && recovered.startedAt && recovered.events.length > 0);
  const expectedCause = interruption === 'restart-worker' ? 'run_owner_missing' : 'user_stop';
  const previous = await evaluate(optionsSession, `(async () => {
    const {runs} = await chrome.runtime.sendMessage({type: 'DIAGNOSTIC_RUN_LIST'});
    const attempt = runs.find(item => item.kind === 'collection' && ['interrupted', 'cancelled'].includes(item.status));
    return attempt && (await chrome.runtime.sendMessage({ type: 'DIAGNOSTIC_RUN_REPORT', runId: attempt.runId })).report;
  })()`);
  assert.equal(previous?.stopCause, expectedCause, 'History must distinguish a worker restart from Stop');
  assert.ok(previous.persistedThroughSeq > 0 && previous.persistedThroughSeq === previous.events.at(-1).seq);
  assert.ok(previous.events.some(item => item.navigationAction?.commandId));
  assert.ok(await clickable('copy', optionsSession));
  assert.ok(await clickable('download', optionsSession));
  report.checks.push('extension options can read saved attempts independently of the current book tab');
  report.complete = true;
} catch (error) {
  report.failure = error.stack || String(error);
  report.pageTargets = cdp && await pageTargets().catch(() => []);
  if (sourceSession) {
    report.inlineState = await evaluate(sourceSession, `({
      url: location.href, hosts: [...document.documentElement.children].map(node => node.id).filter(Boolean),
    })`).catch(() => null);
    report.inlineStart = await nodeById('inline-exporter-start').catch(() => null);
  }
  if (workerSession && sourceTabId) {
    report.navigation = await evaluate(workerSession, `(async () => {
      const [script] = await chrome.scripting.executeScript({ target: {tabId:${sourceTabId}}, func: () => {
        const navigation = globalThis.__materialExporterNavigation?.inspect();
        if (!navigation) return null;
        const { ready, blocked, blockedReasonCode, lessonButton, readinessReason } = navigation;
        return { ready, blocked, blockedReasonCode, lessonButton, readinessReason };
      } });
      return script.result;
    })()`).catch(() => null);
  }
  throw error;
} finally {
  report.documentRequests = documentRequests;
  if (browserErrors.length) report.browserErrors = browserErrors;
  if (!report.complete && stderr) report.chromeStderr = stderr;
  if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
    const closed = once(chrome, 'exit');
    chrome.kill();
    await Promise.race([closed, wait(2000)]);
  }
  await media?.close();
  await writeFile(path.join(output, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  await rm(temporary, { recursive: true, force: true });
}
console.log(JSON.stringify({ output, checks: report.checks, chrome: report.chrome }));

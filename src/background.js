import { appendCapture, appendSnapshot, createWorkspace, isSourceUrl } from './lib/state.js';
import { readWorkspace as readPersistent, updateWorkspace as updatePersistent, releaseWorkspace as releasePersistent, resetWorkspace as resetPersistent, listWorkspaceMetadata } from './lib/store.js';
import { sanitizeUrl, redactSensitive, classifyMaterialPayload } from './lib/security.js';
import { createRunJournal, journalReport } from './lib/run-journal.js';
import { recordConnectionFailure } from './lib/record-connection-failure.js';
import { reportEnvironment } from './lib/report-environment.js';
import { createBookDownloads } from './lib/book-downloads.js';
import { createProblemReport, appendProblemEvent, legacyProblemReport, projectProblemEvent } from './lib/problem-report.js';
import { collectAssets } from './ui/assets.js';
import { exerciseCaptureObservation, hasExerciseCapture } from './lib/exercise-capture.js';
import { createProblemReportStore } from './lib/problem-report-store.js';
import { createBookWorkspaces, sourceBookKey } from './lib/book-workspaces.js';
import { requestSource } from './lib/source-requests.js';
import { recordDownloadResult } from './lib/record-download-result.js';
import { readExportMetadata, saveExportSummary, readExportRecordPage, recordExportResult } from './lib/store.js';
import { createExportWorkspaceCommands } from './lib/export-workspace-commands.js';
import { createSourceNavigation } from './lib/source-navigation.js';
import { navigationErrorCode, sourceStatusError } from './lib/source-navigation-errors.js';
import { navigationDiagnostic } from './lib/navigation-diagnostics.js';
import { hydrateSourceOrigins } from './lib/source-origins.js';
import { prepareSourceSite } from './lib/source-site-registration.js';
import { createExporterBinding } from './lib/exporter-binding.js';
import { exporterBindingDiagnostic } from './lib/exporter-binding-diagnostics.js';
import { collectionResumeInfo } from './lib/collection-resume.js';
import { observePreservedCapture } from './lib/resume-capture.js';
import { createInlineCollectionRunner } from './lib/inline-collection-runner.js';
import { createInlineExporterCommands, isInlineExporterCommand } from './lib/inline-exporter-commands.js';

export function installBackground(chrome, { readWorkspace: readStored = readPersistent, updateWorkspace: updateStored = updatePersistent,
  releaseWorkspace: releaseStored = readStored === readPersistent ? releasePersistent : () => {},
  resetWorkspace: resetStored = readStored === readPersistent ? resetPersistent : null,
  listWorkspaces: listStored = readStored === readPersistent ? listWorkspaceMetadata : async () => [],
  readExportMetadata: readExportMeta = readStored === readPersistent ? readExportMetadata : null,
  saveExportSummary: saveExportProjection = readStored === readPersistent ? saveExportSummary : null,
  readExportRecordPage: readExportPage = readStored === readPersistent ? readExportRecordPage : null,
  recordExportResult: saveExportResult = readStored === readPersistent ? recordExportResult : null } = {}) {
  const epochs = new Map();
  const controllers = new Map();
  const inlineRequestSignals = new Map();
  const captureIds = new Map();
  const begunLeases = new Map();
  const leasePersistence = new Map();
  const sourceOriginsReady = hydrateSourceOrigins(chrome);
  const journal = createRunJournal({ storage: chrome.storage.local || chrome.storage.session });
  void journal.recover().catch(() => {});
  const problemReports = createProblemReportStore({ sessionStorage: chrome.storage.session });
  const catalogue = createBookWorkspaces({ storage: chrome.storage.local || chrome.storage.session,
    sessionStorage: chrome.storage.session, listLegacy: listStored });
  const epochOf = tabId => epochs.get(tabId) || 0;
  const stale = (code = 'stale_collection') => Object.assign(new Error(code === 'stale_capture'
    ? 'Этот ответ относится к предыдущему сбору и не сохранён.'
    : 'Этот сбор уже остановлен или сброшен. Начните новый сбор учебника.'), { code });
  const assertEpoch = (tabId, expected) => { if (epochOf(tabId) !== expected) throw stale(); };
  const controllerFor = tabId => {
    if (!controllers.has(tabId)) controllers.set(tabId, new AbortController());
    return controllers.get(tabId);
  };
  const workspaces = new Map();
  const inventories = new Map();
  const summaries = new Map();
  const readWorkspace = async tabId => {
    if (!workspaces.has(tabId)) {
      const state = await readStored(tabId);
      workspaces.set(tabId, state);
    }
    return workspaces.get(tabId);
  };
  const updateWorkspace = async (tabId, updater, expectedEpoch = epochOf(tabId), epochKey = tabId) => {
    assertEpoch(epochKey, expectedEpoch);
    const check = () => {
      assertEpoch(epochKey, expectedEpoch);
    };
    let retained;
    try {
      await updateStored(tabId, previous => {
        check();
        const cached = workspaces.get(tabId);
        // The transaction still checks the committed revision. Reuse matching
        // immutable record arrays so append-size and duplicate indexes survive
        // IndexedDB's structured clone of the same earlier records.
        const input = cached && (cached.exportRevision || 0) === (previous.exportRevision || 0) ? cached : previous;
        const changed = updater(input);
        if (changed === input) { retained = input; return previous; }
        retained = { ...changed, exportRevision: (previous.exportRevision || 0) + 1 };
        return retained;
      });
      check();
      workspaces.set(tabId, retained);
      return retained;
    } catch (error) {
      // An updater may have prepared a changed root before the disk write
      // failed. Recover from the committed database on the next request.
      if (epochOf(epochKey) === expectedEpoch) { workspaces.delete(tabId); summaries.delete(tabId); inventories.delete(tabId); }
      throw error;
    }
  };
  function assetInventory(tabId, state) {
    let cached = inventories.get(tabId);
    if (!cached || cached.contentRevision !== (state.contentRevision || 0)) {
      const appendOnly = cached && cached.captureCount <= state.captures.length && cached.contentRevision <= (state.contentRevision || 0);
      const captureAssets = appendOnly ? [...cached.captureAssets] : [];
      const known = new Set(captureAssets.map(asset => asset.url));
      for (const asset of collectAssets([], state.captures.slice(appendOnly ? cached.captureCount : 0))) {
        if (!known.has(asset.url)) { known.add(asset.url); captureAssets.push(asset); }
      }
      const found = new Map();
      for (const asset of [...collectAssets(state.snapshots, []), ...captureAssets]) {
        if (!found.has(asset.url)) found.set(asset.url, { ...asset, id: `asset-${String(found.size + 1).padStart(4, '0')}` });
      }
      cached = { contentRevision: state.contentRevision || 0,
        captureCount: state.captures.length, captureAssets, assets: [...found.values()] };
      inventories.set(tabId, cached);
    }
    return cached.assets;
  }
  function summary(tabId, state) {
    const revision = state.exportRevision || 0;
    let cached = summaries.get(tabId);
    if (!cached || cached.exportRevision !== revision) {
      const pick = (value, fields) => Object.fromEntries(fields.filter(field => value[field] !== undefined).map(field => [field, value[field]]));
      cached = { ...state, exportRevision: revision,
        snapshots: state.snapshots.map(snapshot => pick(snapshot, ['url', 'title', 'capturedAt', 'route', 'warnings', 'links', 'materialLinks'])),
        captures: state.captures.map(capture => ({ ...pick(capture, ['kind', 'url', 'pageUrl', 'receivedAt']), data: capture.data != null ? true : null })),
        assetInventory: assetInventory(tabId, state) };
      summaries.set(tabId, cached);
    }
    return cached;
  }
  const exportCommands = createExportWorkspaceCommands({ readMetadata: readExportMeta, saveSummary: saveExportProjection,
    readWorkspace, summary, release(storageId) {
      workspaces.delete(storageId); inventories.delete(storageId); summaries.delete(storageId); releaseStored(storageId);
    } });
  const sessionKey = tabId => `capture:${tabId}`;
  const captureKey = tabId => `capture-id:${tabId}`;
  const leaseKey = tabId => `collection:${tabId}`;
  const ownerKey = tabId => `collection-owner:${tabId}`;
  const pending = new Map();
  const runMutations = new Set(['END_COLLECTION', 'SAVE_COLLECTION', 'START_CAPTURE', 'STOP_CAPTURE', 'CLEAR_CAPTURE', 'TAKE_SNAPSHOT', 'PREPARE_BOOK', 'OPEN_MATERIAL_ITEM', 'OPEN_CONFIRMED_LESSON', 'NAVIGATE_SOURCE', 'RETRY_SOURCE_NAVIGATION', 'RETRY_DEFINITION_REQUEST']);
  const mutations = new Set(['BEGIN_COLLECTION', 'END_COLLECTION', 'SAVE_COLLECTION', 'START_CAPTURE', 'STOP_CAPTURE', 'CLEAR_CAPTURE', 'TAKE_SNAPSHOT', 'PREPARE_BOOK', 'OPEN_MATERIAL_ITEM', 'OPEN_CONFIRMED_LESSON', 'NAVIGATE_SOURCE', 'RETRY_SOURCE_NAVIGATION', 'RETRY_DEFINITION_REQUEST']);
  const issueWarnings = Object.freeze({
    response_too_large: 'Ответ с учебным материалом превышает допустимый размер и не сохранён. Полнота архива не подтверждена.',
    response_too_complex: 'Ответ с учебным материалом слишком сложный и не сохранён. Полнота архива не подтверждена.',
    bootstrap_overflow: 'Часть ответов, полученных при загрузке страницы, не поместилась в буфер и не сохранена.',
    bootstrap_navigation_changed: 'Во время загрузки ответов страница изменилась. Ответы с неоднозначной привязкой не сохранены.',
  });
  // Navigation identifies these materials by IDs in their path. Keep query/hash
  // in saved source references, but do not mistake view/tracking parameters for
  // a different book or section when guarding a navigation command.
  const navigationUrl = value => {
    if (!isSourceUrl(value)) return '';
    const url = new URL(value);
    return /^\/cabinet\/(?:school|teacher)\/materials\/book\/\d+\/content\/?$/.test(url.pathname) ||
      /^\/lesson-editor\/book\/\d+\/lesson\/\d+(?:\/section(?:\/(?:\d+|for-homework))?)?\/?$/.test(url.pathname)
      ? `${url.origin}${url.pathname}` : '';
  };
  const sameMaterialPage = (left, right) => Boolean(navigationUrl(left) && navigationUrl(left) === navigationUrl(right));
  const requireDocumentToken = value => {
    if (typeof value !== 'string' || !/^[a-zA-Z0-9-]{16,100}$/.test(value)) {
      throw Object.assign(new Error('Обновите расширение и перезагрузите вкладку учебника перед сбором.'), { code: 'source_update_required' });
    }
    return value;
  };
  const exporterBinding = createExporterBinding(chrome);
  const matchesInlineRun = (lease, run) => Boolean(run?.active && lease?.inlineRunId === run.id && lease.workspaceId === run.workspaceId);
  const ownsLease = (tabId, lease) => lease.inlineRunId
    ? matchesInlineRun(lease, inlineRunner.get(tabId))
    : exporterBinding.isOwner(lease.ownerTabId, tabId, lease.workspaceId, lease.ownerDocumentId);
  const isDashboard = exporterBinding.isDashboard;
  chrome.webNavigation?.onBeforeNavigate?.addListener(event => {
    if (event.frameId === 0) exporterBinding.navigationStarted(event.tabId);
  });
  const requireOwner = async (sender, sourceTabId, workspaceId, operation) => {
    const epoch = epochOf(sourceTabId);
    try { return await exporterBinding.requireOwner(sender.tab?.id, sourceTabId, workspaceId, { sender, operation }); }
    catch (error) {
      // A queued command can outlive its dashboard. Retain the interrupted
      // report before rejecting it, without touching a newer source epoch.
      if (error.code === 'exporter_binding_mismatch' && Number.isInteger(sourceTabId)) await activeLease(sourceTabId, undefined, epoch);
      throw error;
    }
  };
  const isSource = sender => sender.id === chrome.runtime.id && Number.isInteger(sender.tab?.id) &&
    sender.frameId === 0 && isSourceUrl(sender.url);
  const sourceNavigation = createSourceNavigation({ chrome, canonicalUrl: navigationUrl, bookKey: sourceBookKey,
    sendSource, onChange: tabId => { void notify(tabId).catch(() => {}); },
    async authorize(intent) {
      await sourceOriginsReady;
      const epoch = epochOf(intent.tabId), lease = await leaseRecord(intent.tabId);
      if (!lease || lease.collectionId !== intent.collectionId || lease.ownerTabId !== intent.ownerTabId ||
        (lease.workspaceId || null) !== (intent.workspaceId || null) || !await enabled(intent.tabId) ||
        !await ownsLease(intent.tabId, lease)) throw stale();
      if (lease.bookKey && lease.bookKey !== intent.bookKey) throw stale();
      if (intent.workspaceId && (await catalogue.get(intent.workspaceId))?.bookKey !== intent.bookKey) throw stale();
      assertEpoch(intent.tabId, epoch);
      return () => assertEpoch(intent.tabId, epoch);
    } });

  async function captureIdFor(tabId) {
    if (!captureIds.has(tabId)) {
      const stored = (await chrome.storage.session.get(captureKey(tabId)))[captureKey(tabId)] || null;
      if (!captureIds.has(tabId)) captureIds.set(tabId, stored);
    }
    return captureIds.get(tabId);
  }
  async function enabled(tabId) { return Boolean((await chrome.storage.session.get(sessionKey(tabId)))[sessionKey(tabId)]); }
  async function leaseRecord(tabId) { return (await chrome.storage.session.get(leaseKey(tabId)))[leaseKey(tabId)]; }
  function enqueue(tabId, action) {
    const operation = (pending.get(tabId) || Promise.resolve()).catch(() => {}).then(action);
    pending.set(tabId, operation);
    const cleanup = () => { if (pending.get(tabId) === operation) pending.delete(tabId); };
    operation.then(cleanup, cleanup);
    return operation;
  }
  async function notify(tabId, workspaceId) {
    if (!workspaceId) workspaceId = (await leaseRecord(tabId))?.workspaceId;
    try { await chrome.runtime.sendMessage({ type: 'STATE_CHANGED', tabId, ...(workspaceId ? { workspaceId } : {}) }); } catch { /* Dashboard may be closed. */ }
  }
  function sourceError(code) {
    const message = code === 'source_closed'
      ? 'Вкладка с учебником закрыта. Откройте нужную книгу и нажмите значок расширения.'
      : 'Нет связи с книгой. Обновите вкладку книги и снова нажмите значок exporter. Старую страницу экспортера закройте.';
    return Object.assign(new Error(message), { code });
  }
  async function source(tabId) {
    let tab;
    try { tab = await chrome.tabs.get(tabId); }
    catch { throw sourceError('source_closed'); }
    if (!isSourceUrl(tab.url)) {
      const lease = await leaseRecord(tabId);
      throw sourceStatusError(await sourceNavigation.status({ tabId, ownerTabId: lease?.ownerTabId,
        collectionId: lease?.collectionId, workspaceId: lease?.workspaceId, bookKey: lease?.bookKey || sourceBookKey(tab.pendingUrl) }));
    }
    return { tabId, title: tab.title || 'Учебные материалы', url: sanitizeUrl(tab.url) };
  }
  async function capturePageUrl(sender) {
    // MessageSender.url is the document's original address and can stay on the
    // book contents after the SPA opens lessons. Read the browser-owned tab URL
    // for each response; a page-provided pageUrl is never authoritative.
    const current = new URL((await source(sender.tab.id)).url);
    const document = new URL(sender.url);
    if (current.origin !== document.origin) throw new Error('Источник ответа не совпадает с текущей вкладкой. Ответ не сохранён.');
    return current.href;
  }
  async function sendSource(tabId, message, expectedEpoch = epochOf(tabId)) {
    assertEpoch(tabId, expectedEpoch);
    const sourceSignal = controllerFor(tabId).signal;
    const runSignal = inlineRequestSignals.get(tabId);
    const signal = runSignal ? AbortSignal.any([sourceSignal, runSignal]) : sourceSignal;
    let response;
    try {
      response = await requestSource(() => chrome.tabs.sendMessage(tabId, message), { signal, timeoutMs: message.sourceTimeoutMs });
      assertEpoch(tabId, expectedEpoch);
    } catch (error) {
      assertEpoch(tabId, expectedEpoch);
      if (/receiving end does not exist/i.test(error?.message || '')) throw Object.assign(sourceError('source_disconnected'), { notDelivered: true });
      if (/could not establish connection|message port closed|asynchronous response|extension context invalidated|the page keeping the extension port is moved into back\/forward cache, so the message channel is closed\.?/i.test(error?.message || '')) throw sourceError('source_disconnected');
      throw error;
    }
    if (response == null) throw sourceError('source_disconnected');
    return response;
  }
  async function stopCapture(tabId, expectedEpoch = epochOf(tabId), waitForSource = true) {
    assertEpoch(tabId, expectedEpoch);
    const captureId = await captureIdFor(tabId);
    assertEpoch(tabId, expectedEpoch);
    captureIds.set(tabId, null);
    await Promise.all([chrome.storage.session.remove(sessionKey(tabId)), chrome.storage.session.remove(captureKey(tabId))]);
    assertEpoch(tabId, expectedEpoch);
    if (!waitForSource) {
      void chrome.tabs.sendMessage(tabId, { type: 'CAPTURE_STOP', captureId }).catch(() => {});
      return;
    }
    try { await sendSource(tabId, { type: 'CAPTURE_STOP', captureId }, expectedEpoch); }
    catch (error) { if (error.code === 'stale_collection') throw error; }
  }
  async function releaseLease(tabId, lease, interrupted = false, expectedEpoch = epochOf(tabId)) {
    await sourceNavigation.clear(tabId);
    await stopCapture(tabId, expectedEpoch, !interrupted);
    assertEpoch(tabId, expectedEpoch);
    await chrome.storage.session.remove(leaseKey(tabId));
    if (begunLeases.get(tabId)?.collectionId === lease.collectionId) begunLeases.delete(tabId);
    const reverse = (await chrome.storage.session.get(ownerKey(lease.ownerTabId)))[ownerKey(lease.ownerTabId)];
    assertEpoch(tabId, expectedEpoch);
    if (reverse === tabId) await chrome.storage.session.remove(ownerKey(lease.ownerTabId));
    if (interrupted) {
      await updateWorkspace(lease.storageId ?? tabId, state => {
        if (state.collection?.status !== 'running') return state;
        const reason = typeof interrupted === 'string' ? interrupted : 'Окно обхода или исходная вкладка закрыты. Сохранённые данные доступны для скачивания.';
        return { ...state, collection: { ...state.collection, status: 'cancelled', finishedAt: new Date().toISOString(),
          items: (state.collection.items || []).map(item => item.status === 'running' ? { ...item, status: 'cancelled' } : item),
          warnings: [...new Set([...(state.collection.warnings || []), reason])] } };
      }, expectedEpoch, tabId);
    }
    assertEpoch(tabId, expectedEpoch);
    await notify(tabId, lease.workspaceId);
  }
  async function activeLease(tabId, requesterId, expectedEpoch = epochOf(tabId)) {
    const lease = await leaseRecord(tabId);
    assertEpoch(tabId, expectedEpoch);
    if (!lease) return null;
    try {
      if (!await ownsLease(tabId, lease)) throw new Error('Owner navigated away');
    }
    catch {
      assertEpoch(tabId, expectedEpoch);
      await releaseLease(tabId, lease, lease.inlineRunId && !inlineRunner.get(tabId)
        ? 'Обработчик сбора перезапущен. Последняя подтверждённая операция сохранена в диагностике.'
        : true, expectedEpoch);
      if (requesterId === lease.ownerTabId) throw new Error('Окно обхода закрыто. Повторно откройте расширение.');
      return null;
    }
    assertEpoch(tabId, expectedEpoch);
    return lease;
  }

  async function resolveWorkspace(tabId, workspaceId) {
    if (workspaceId) {
      const retained = await catalogue.get(workspaceId);
      if (!retained) throw new Error('Сохранённая книга недоступна в этой сессии Chrome.');
      return retained;
    }
    const current = await source(tabId);
    let entries = await catalogue.list();
    if (!entries.some(entry => entry.storageId === tabId)) {
      await catalogue.adopt(tabId, await readStored(tabId));
      entries = await catalogue.list();
    }
    const candidates = entries.filter(entry => entry.bookKey === sourceBookKey(current.url));
    let active;
    for (const candidate of candidates) {
      const run = inlineRunner.get(candidate.sourceTabId);
      if (run?.active && run.workspaceId === candidate.workspaceId) { active = candidate; break; }
      const lease = Number.isInteger(candidate.sourceTabId) && await leaseRecord(candidate.sourceTabId);
      if (lease?.workspaceId === candidate.workspaceId) { active = candidate; break; }
    }
    if (active) return active;
    return catalogue.resolve({ sourceTabId: tabId, url: current.url });
  }
  async function exportRecords(storageId, message) {
    if (readExportPage) return readExportPage(storageId, message);
    const state = await readWorkspace(storageId), revision = state.exportRevision || 0;
    if (!Number.isSafeInteger(message.revision) || message.revision !== revision) throw Object.assign(new Error('Собранные материалы изменились во время подготовки архива. Повторите скачивание.'), { code: 'export_changed' });
    if (!['snapshots', 'captures'].includes(message.kind) || !Number.isSafeInteger(message.offset) || message.offset < 0 ||
      !Number.isSafeInteger(message.limit) || message.limit < 1 || message.limit > 32 || message.offset > state[message.kind].length) throw new Error('Недопустимая страница исходных записей.');
    const sourceRecords = state[message.kind], records = [];
    let bytes = 0;
    for (const record of sourceRecords.slice(message.offset, message.offset + message.limit)) {
      const size = new TextEncoder().encode(JSON.stringify(record)).length;
      if (records.length && bytes + size > 12 * 1024 * 1024) break;
      if (size > 12 * 1024 * 1024) throw new Error('Сохранённая запись слишком большая для передачи браузером. Начните новый сбор обновлённым расширением.');
      records.push(record); bytes += size;
    }
    return { ok: true, records, nextOffset: message.offset + records.length, total: sourceRecords.length, revision };
  }
  const downloads = createBookDownloads({ chrome, journal, reportEnvironment, reports: problemReports, readPage: exportRecords,
    exportInfo: exportCommands.info,
    async recordResult(job, result) {
      const state = saveExportResult ? await saveExportResult(job.storageId, result)
        : await updateWorkspace(job.storageId, previous => recordDownloadResult(previous, result));
      if (saveExportResult) {
        workspaces.delete(job.storageId); summaries.delete(job.storageId); inventories.delete(job.storageId); releaseStored(job.storageId);
      }
      await catalogue.update(job.workspaceId, { state });
    },
    async diagnosticReport(workspace, retained, navigation) {
      const book = workspace.book || { rootUrl: retained.collection?.rootUrl, title: retained.collection?.title };
      const entry = await journal.latest(workspace.workspaceId);
      if (entry) {
        const report = journalReport(entry);
        if (navigation?.blocked) {
          // This observation belongs to the current page, which can have changed since the recorded run.
          report.currentPage = projectProblemEvent({ stage: 'connection', status: 'failed', reason: 'navigation_blocked',
            url: navigation.url, blockedReasonCode: navigation.blockedReasonCode, lessonButton: navigation.lessonButton });
        }
        return report;
      }
      const saved = await problemReports.get(workspace.workspaceId);
      const options = { book, extensionVersion: chrome.runtime.getManifest?.().version, collectionDiagnostics: retained.collection?.diagnostics };
      let report = saved?.report ? createProblemReport({ ...saved.report, ...(options.collectionDiagnostics ? { collectionDiagnostics: options.collectionDiagnostics } : {}) })
        : legacyProblemReport(options) || createProblemReport(options);
      if (navigation?.blocked) report = appendProblemEvent(report, { stage: navigation.kind === 'lesson' ? 'open_section' : 'book',
        status: 'failed', reason: 'navigation_blocked', url: navigation.url, blockedReasonCode: navigation.blockedReasonCode, lessonButton: navigation.lessonButton });
      return report;
    },
  });

  const inlineOperations = new Set(['GET_NAVIGATION', 'BEGIN_COLLECTION', 'CLEAR_CAPTURE', 'SAVE_COLLECTION', 'START_CAPTURE',
    'STOP_CAPTURE', 'END_COLLECTION', 'GET_SOURCE_STATUS', 'GET_STATE', 'NAVIGATE_SOURCE', 'PREPARE_BOOK', 'OPEN_MATERIAL_ITEM',
    'OPEN_CONFIRMED_LESSON', 'TAKE_SNAPSHOT', 'RETRY_SOURCE_NAVIGATION', 'RETRY_DEFINITION_REQUEST']);
  const inlineRunner = createInlineCollectionRunner({
    journal, extensionVersion: chrome.runtime.getManifest?.().version,
    request(run, type, payload) {
      if (!inlineOperations.has(type)) throw stale();
      const tabId = run.sourceTabId, epoch = epochOf(tabId);
      return enqueue(tabId, async () => {
        if (inlineRunner.get(tabId) !== run || !run.active) throw stale();
        const cleanup = ['STOP_CAPTURE', 'END_COLLECTION', 'SAVE_COLLECTION'].includes(type);
        const signal = run.controller.signal;
        if (!cleanup && signal.aborted) throw signal.reason;
        if (!cleanup) inlineRequestSignals.set(tabId, signal);
        try {
          const response = await handle({ ...payload, type, tabId, workspaceId: run.workspaceId }, null, epoch, run);
          if (!response?.ok) throw Object.assign(new Error(response?.error || 'Команда сбора не выполнена.'), {
            code: response?.code, blockedReasonCode: response?.blockedReasonCode, lessonButton: response?.lessonButton,
            networkError: navigationErrorCode(response?.networkError), navigation: navigationDiagnostic(response?.navigation),
            expectedUrl: navigationUrl(response?.expectedUrl), observedUrl: navigationUrl(response?.observedUrl),
          });
          return response;
        } finally {
          if (!cleanup) inlineRequestSignals.delete(tabId);
        }
      });
    },
    async onFinish(run) {
      await enqueue(run.sourceTabId, async () => {
        const lease = await leaseRecord(run.sourceTabId);
        if (matchesInlineRun(lease, run)) {
          await releaseLease(run.sourceTabId, lease, 'Сбор прерван. Подтверждённые разделы сохранены.');
        }
      });

    },
  });
  const inlineExporter = createInlineExporterCommands({ chrome, isSource, navigationUrl, source, readWorkspace, catalogue,
    readExportState: async id => workspaces.get(id) || await exportCommands.readSummary(id) || await readWorkspace(id),
    runner: inlineRunner, activeLease, problemReports, journal, downloads, sendSource, enqueue });

  const openingExporters = new Map();
  chrome.action.onClicked.addListener(tab => {
    const startedAt = new Date().toISOString();
    const permission = downloads.toolbarPermission(tab);
    if (permission) return permission.catch(() => {});
    const preparingSource = prepareSourceSite(chrome, tab);
    void preparingSource.catch(() => {});
    const open = async () => {
      await sourceOriginsReady;
      await preparingSource;
      if (await downloads.restoreToolbarPermission(tab)) return;
      const workspace = await resolveWorkspace(tab.id);
      const sourceId = workspace.sourceTabId;
      if (sourceId !== tab.id) await chrome.tabs.update(sourceId, { active: true });
      if (!await inlineExporter.activate(sourceId, workspace)) throw sourceError('source_disconnected');
      await chrome.action.setBadgeText?.({ tabId: tab.id, text: '' });
      await chrome.action.setTitle?.({ tabId: tab.id, title: 'exporter' });
    };
    const key = sourceBookKey(tab.url) || 'no-book';
    const operation = (openingExporters.get(key) || Promise.resolve()).catch(() => {}).then(open);
    openingExporters.set(key, operation);
    const clear = () => { if (openingExporters.get(key) === operation) openingExporters.delete(key); };
    operation.then(clear, clear);
    return operation.catch(async error => {
      await Promise.allSettled([
        recordConnectionFailure(journal, tab, startedAt, error.code, chrome.runtime.getManifest?.().version),
        chrome.action.setBadgeText?.({ tabId: tab.id, text: '!' }),
        chrome.action.setTitle?.({ tabId: tab.id, title: error.code === 'permission_denied' ? error.message
          : 'Откройте содержание книги, обновите страницу и нажмите значок экспортёра.' }),
      ]);
    });
  });
  chrome.tabs.onRemoved.addListener(tabId => {
    exporterBinding.invalidate(tabId);
    const inline = inlineRunner.get(tabId);
    if (inline?.active) inlineRunner.stop(tabId, inline.workspaceId, 'tab_closed');
    void sourceNavigation.clear(tabId).catch(() => {});
    const cleanup = async () => {
      const ownedSource = (await chrome.storage.session.get(ownerKey(tabId)))[ownerKey(tabId)];
      try {
        if (Number.isInteger(ownedSource)) {
          await enqueue(ownedSource, async () => {
            const lease = await leaseRecord(ownedSource);
            if (lease?.ownerTabId === tabId) await releaseLease(ownedSource, lease, true);
            else await chrome.storage.session.remove(ownerKey(tabId));
          });
        }
        await enqueue(tabId, async () => {
          const lease = await leaseRecord(tabId);
          if (lease) await releaseLease(tabId, lease, true);
          else await chrome.storage.session.remove(sessionKey(tabId));
        });
      } finally {
        inlineRunner.forget(tabId);
        await inlineExporter.clear(tabId);
        // Retain the committed book on disk for download, while releasing its
        // potentially large worker cache after the final lease update.
        const entries = await catalogue.list();
        const scoped = entries.filter(entry => entry.sourceTabId === tabId || entry.sourceTabId === ownedSource);
        for (const id of new Set([tabId, ownedSource, ...scoped.map(entry => entry.storageId)])) {
          if (id == null) continue;
          const retained = workspaces.has(id);
          workspaces.delete(id); inventories.delete(id); summaries.delete(id);
          if (retained) await releaseStored(id);
        }
      }
    };
    void cleanup().catch(() => {});
  });
  chrome.tabs.onUpdated?.addListener((tabId, changeInfo) => {
    if (!changeInfo.url && !['loading', 'complete'].includes(changeInfo.status)) return;
    const run = inlineRunner.get(tabId);
    if (run?.active && /^https?:\/\//.test(changeInfo.url || '') && sourceBookKey(changeInfo.url) !== sourceBookKey(run.book.rootUrl)) {
      inlineRunner.stop(tabId, run.workspaceId, 'source_left_page');
    }
    const cleanup = async () => {
      exporterBinding.invalidate(tabId, changeInfo);
      if (!changeInfo.url && changeInfo.status !== 'loading') return;
      const sourceTabId = (await chrome.storage.session.get(ownerKey(tabId)))[ownerKey(tabId)];
      if (!Number.isInteger(sourceTabId)) return;
      await enqueue(sourceTabId, async () => {
        const lease = await leaseRecord(sourceTabId);
        if (lease?.ownerTabId === tabId && !lease.inlineRunId && !await ownsLease(sourceTabId, lease)) await releaseLease(sourceTabId, lease, true);
      });
    };
    void cleanup().catch(() => {});
  });

  function assertCollectionBook(state, lease, pageUrl) {
    if (!lease || state.collection?.status !== 'running' || !isSourceUrl(state.collection.rootUrl)) return;
    const root = new URL(state.collection.rootUrl), current = new URL(pageUrl);
    const book = root.pathname.match(/\/book\/([^/]+)/)?.[1];
    if (book && (current.origin !== root.origin || current.pathname.match(/\/book\/([^/]+)/)?.[1] !== book)) {
      throw new Error('Исходная вкладка перешла в другой учебник. Ответ не сохранён.');
    }
  }

  async function handle(message, sender, expectedEpoch, inlineRun) {
    const senderTabId = inlineRun?.sourceTabId ?? sender?.tab?.id;
    const tabIdForEpoch = !inlineRun && isSource(sender) ? senderTabId : message.tabId;
    const assertPreflight = () => {
      assertEpoch(tabIdForEpoch, expectedEpoch);
    };
    assertPreflight();
    let workspace = null;
    if (inlineRun) {
      workspace = await resolveWorkspace(null, inlineRun.workspaceId);
      if (workspace.sourceTabId !== inlineRun.sourceTabId || workspace.bookKey !== sourceBookKey(inlineRun.book.rootUrl)) throw stale();
      assertPreflight();
    } else if (message.workspaceId) {
      if (!isDashboard(sender)) throw new Error('Недоступная команда.');
      workspace = await resolveWorkspace(null, message.workspaceId);
      await requireOwner(sender, message.tabId, workspace.workspaceId, message.type);
      assertPreflight();
    } else if (isDashboard(sender)) {
      await requireOwner(sender, message.tabId, undefined, message.type);
      assertPreflight();
    } else if (isSource(sender)) {
      const lease = await leaseRecord(sender.tab.id);
      if (lease?.workspaceId) workspace = await resolveWorkspace(null, lease.workspaceId);
    }
    const storageId = workspace?.storageId ?? tabIdForEpoch;
    const updateForRun = (_tabId, updater) => updateWorkspace(storageId, updater, expectedEpoch, tabIdForEpoch);

    if (message.type === 'CAPTURE_READY') {
      if (!isSource(sender)) return { enabled: false };
      await activeLease(sender.tab.id, undefined, expectedEpoch);
      const captureId = await captureIdFor(sender.tab.id);
      assertEpoch(sender.tab.id, expectedEpoch);
      return { enabled: Boolean(captureId && await enabled(sender.tab.id)), captureId };
    }
    if (message.type === 'CAPTURE_EVENT' || message.type === 'CAPTURE_ISSUE') {
      if (!isSource(sender)) return { ok: false, error: 'Сбор выключен.' };
      const lease = await activeLease(sender.tab.id, undefined, expectedEpoch);
      const captureId = await captureIdFor(sender.tab.id);
      if (!captureId || message.captureId !== captureId) throw stale('stale_capture');
      if (!await enabled(sender.tab.id)) return { ok: false, error: 'Сбор выключен.' };
      const pageUrl = await capturePageUrl(sender);
      if (message.observedUrl !== undefined && !sameMaterialPage(message.observedUrl, pageUrl)) {
        throw Object.assign(new Error('Раздел изменился до сохранения ответа.'), { code: 'source_changed' });
      }
      let exerciseCapture;
      if (message.type === 'CAPTURE_ISSUE' && !Object.hasOwn(issueWarnings, message.code)) throw new Error('Неизвестная ошибка сбора.');
      await updateForRun(sender.tab.id, state => {
        // Only a running collection determines a selected book. The sender's
        // original document may belong to a previously opened SPA book.
        assertCollectionBook(state, lease, pageUrl);
        if (message.type === 'CAPTURE_ISSUE') {
          const warning = issueWarnings[message.code];
          return { ...state, dropped: (state.dropped || 0) + 1,
            warnings: [...new Set([...(state.warnings || []), warning])], updatedAt: new Date().toISOString() };
        }
        const before = state.dropped || 0;
        const incoming = { ...message.event, pageUrl };
        const preserved = observePreservedCapture(state, incoming, { resume: lease.mode === 'resume' });
        if (preserved) {
          exerciseCapture = preserved.exerciseCapture;
          return preserved.state;
        }
        const next = appendCapture(state, incoming);
        if ((next.dropped || 0) === before && ['fetch', 'xhr', 'websocket'].includes(incoming.kind) && classifyMaterialPayload(incoming)) {
          exerciseCapture = exerciseCaptureObservation(incoming, pageUrl, next.captures);
        }
        return next;
      });
      await notify(sender.tab.id);
      return { ok: true, ...(exerciseCapture ? { exerciseCapture } : {}) };
    }
    if (!inlineRun && !isDashboard(sender)) return { ok: false, error: 'Недоступная команда.' };
    const tabId = message.tabId;
    if (!Number.isInteger(tabId) || tabId <= 0) throw new Error('Откройте учебные материалы и нажмите значок расширения в этой вкладке.');
    const sourceLease = await activeLease(tabId, senderTabId, expectedEpoch);
    const lease = sourceLease && (!workspace || sourceLease.workspaceId === workspace.workspaceId) ? sourceLease : null;
    if (workspace && mutations.has(message.type) && !['SAVE_COLLECTION', 'STOP_CAPTURE', 'END_COLLECTION', 'RETRY_SOURCE_NAVIGATION'].includes(message.type)) {
      if (workspace.sourceTabId !== tabId) throw Object.assign(new Error('Эта книга открыта в другой вкладке. Перейдите в неё и нажмите значок расширения.'), { code: 'source_changed' });
      if (sourceLease && sourceLease.workspaceId !== workspace.workspaceId) throw new Error('Эта вкладка уже собирает другую книгу. Дождитесь завершения или откройте книгу в отдельной вкладке.');
      const current = await source(tabId);
      if (sourceBookKey(current.url) !== workspace.bookKey) throw Object.assign(new Error('В исходной вкладке открыта другая книга. Откройте нужную книгу и нажмите значок расширения.'), { code: 'source_changed' });
    }
    if (mutations.has(message.type)) {
      if (!inlineRun && inlineRunner.get(tabId)?.active) {
        throw Object.assign(new Error('Сбор уже идёт в панели книги.'), { code: 'collection_locked' });
      }
      if (inlineRun ? sourceLease && !matchesInlineRun(sourceLease, inlineRun) : lease && lease.ownerTabId !== senderTabId) {
        throw new Error('Эта вкладка уже собирается в другом окне экспортера. Остановите обход в том окне.');
      }
    }
    if (runMutations.has(message.type) && (!lease || !lease.collectionId || message.collectionId !== lease.collectionId)) throw stale();
    // A message sent just before the owner navigated away can arrive after its
    // lease cleanup. It must not restore a running report or restart capture.
    if (!inlineRun && !lease && mutations.has(message.type) && Number.isInteger(senderTabId)) {
      await requireOwner(sender, tabId, workspace?.workspaceId, message.type);
    }
    switch (message.type) {
      case 'BEGIN_COLLECTION': {
        if (message.mode !== undefined && !['new', 'resume'].includes(message.mode)) throw new Error('Неизвестный режим сбора.');
        const ownerTabId = senderTabId;
        if (!Number.isInteger(ownerTabId) || ownerTabId <= 0) throw new Error('Обход должен запускаться из вкладки экспортера.');
        if (!inlineRun) await requireOwner(sender, tabId, workspace?.workspaceId, message.type);
        const currentSource = await source(tabId);
        const previousSource = (await chrome.storage.session.get(ownerKey(ownerTabId)))[ownerKey(ownerTabId)];
        if (Number.isInteger(previousSource) && previousSource !== tabId && await activeLease(previousSource)) throw new Error('В этом окне уже запущен обход другого источника.');
        const previousPersistence = leasePersistence.get(tabId);
        if (previousPersistence) await previousPersistence;
        assertPreflight();
        if (inlineRun?.controller.signal.aborted) throw inlineRun.controller.signal.reason;
        if (message.mode === 'resume') {
          const retained = await readWorkspace(storageId);
          if (retained.collection?.status === 'finished' || retained.dropped || !collectionResumeInfo(retained).available || sourceBookKey(retained.collection?.rootUrl) !== sourceBookKey(currentSource.url)) {
            throw Object.assign(new Error('Нет подтверждённого сохранённого сбора этой книги для продолжения.'), { code: 'resume_unavailable' });
          }
          assertPreflight();
        if (inlineRun?.controller.signal.aborted) throw inlineRun.controller.signal.reason;
        }
        const collectionId = lease?.collectionId || crypto.randomUUID();
        const scoped = { ownerTabId, ...(inlineRun ? { inlineRunId: inlineRun.id } : { ownerDocumentId: sender.documentId }),
          collectionId, mode: message.mode === 'resume' ? 'resume' : 'new', bookKey: workspace?.bookKey || sourceBookKey(currentSource.url),
          ...(message.requestId ? { requestId: message.requestId } : {}), ...(workspace ? { workspaceId: workspace.workspaceId, storageId } : {}) };
        begunLeases.set(tabId, scoped);
        const persisted = chrome.storage.session.set({ [leaseKey(tabId)]: scoped, [ownerKey(ownerTabId)]: tabId }).then(async () => {
          if (epochOf(tabId) === expectedEpoch && !inlineRun?.controller.signal.aborted) return;
          if (begunLeases.get(tabId) === scoped) begunLeases.delete(tabId);
          const late = await leaseRecord(tabId);
          if (late?.collectionId === collectionId) await Promise.all([leaseKey(tabId), ownerKey(ownerTabId)].map(key => chrome.storage.session.remove(key)));
        });
        leasePersistence.set(tabId, persisted);
        try { await persisted; } finally { if (leasePersistence.get(tabId) === persisted) leasePersistence.delete(tabId); }
        assertPreflight();
        if (inlineRun?.controller.signal.aborted) throw inlineRun.controller.signal.reason;
        return { ok: true, collectionId };
      }
      case 'END_COLLECTION': {
        if (lease) await releaseLease(tabId, lease, 'Обход остановлен. Сохранённые данные доступны для скачивания.', expectedEpoch);
        return { ok: true };
      }
      case 'GET_SOURCE_STATUS': {
        if (!inlineRun) await requireOwner(sender, tabId, workspace?.workspaceId, message.type);
        if (message.collectionId && (!lease || message.collectionId !== lease.collectionId || lease.ownerTabId !== senderTabId)) throw stale();
        return { ok: true, sourceStatus: await sourceNavigation.status({ tabId, ownerTabId: senderTabId,
          collectionId: lease?.collectionId, workspaceId: workspace?.workspaceId, bookKey: workspace?.bookKey || lease?.bookKey }, message.transitionId, message.commandId) };
      }
      case 'RETRY_SOURCE_NAVIGATION': {
        if (!lease) throw stale();
        if (!inlineRun) await requireOwner(sender, tabId, workspace?.workspaceId, message.type);
        return await sourceNavigation[message.stalled ? 'recoverStalled' : 'retry']({ tabId, ownerTabId: senderTabId, collectionId: lease.collectionId,
          workspaceId: workspace?.workspaceId, bookKey: workspace?.bookKey || lease.bookKey }, message.transitionId);
      }
      case 'RETRY_DEFINITION_REQUEST': {
        const { transitionId } = message;
        if (!lease || typeof transitionId !== 'string' || !transitionId) throw stale();
        await sourceNavigation.validate({ tabId, ownerTabId: senderTabId, collectionId: lease.collectionId,
          workspaceId: workspace?.workspaceId, bookKey: workspace?.bookKey || lease.bookKey }, transitionId);
        // No provider's request/correlation protocol is verified yet. Never replay an unknown request.
        return { ok: true, retried: false, reason: 'protocol_unverified' };
      }
      case 'GET_STATE': {
        const projection = message.summary ? await exportCommands.readSummary(storageId) : null;
        const state = projection || await readWorkspace(storageId);
        return { ok: true, state: { ...(message.summary && !projection ? summary(storageId, state) : state), ...(workspace?.book && !state.book ? { book: workspace.book } : {}), enabled: Boolean((!workspace || lease) && await enabled(tabId)), collectionLocked: Boolean(lease && lease.ownerTabId !== senderTabId), ...(lease?.ownerTabId === senderTabId ? { collectionId: lease.collectionId } : {}) } };
      }
      case 'START_CAPTURE': {
        await source(tabId);
        assertEpoch(tabId, expectedEpoch);
        const captureId = crypto.randomUUID();
        captureIds.set(tabId, captureId);
        await chrome.storage.session.set({ [sessionKey(tabId)]: true, [captureKey(tabId)]: captureId });
        try {
          assertEpoch(tabId, expectedEpoch);
          const response = await sendSource(tabId, { type: 'CAPTURE_START', captureId }, expectedEpoch);
          if (!response?.ok) throw new Error(response?.error || 'Сбор не включился.');
          if (response.captureId !== captureId) throw Object.assign(new Error('Обновите расширение и перезагрузите вкладку учебника. Старая версия страницы не поддерживает безопасный сброс.'), { code: 'source_update_required' });
        } catch (error) {
          if (captureIds.get(tabId) === captureId) {
            captureIds.set(tabId, null);
            await Promise.all([chrome.storage.session.remove(sessionKey(tabId)), chrome.storage.session.remove(captureKey(tabId))]);
          }
          throw error;
        }
        await notify(tabId);
        return { ok: true, captureId };
      }
      case 'STOP_CAPTURE': {
        await stopCapture(tabId, expectedEpoch, !inlineRun?.controller.signal.aborted);
        await notify(tabId);
        return { ok: true };
      }
      case 'TAKE_SNAPSHOT': {
        const current = await source(tabId);
        if (message.expectedUrl && !sameMaterialPage(message.expectedUrl, current.url)) throw new Error('Исходная вкладка изменилась. Обход остановлен.');
        const document = message.expectedUrl || message.expectedDocumentToken !== undefined
          ? { expectedDocumentToken: requireDocumentToken(message.expectedDocumentToken) } : {};
        const response = await sendSource(tabId, { type: 'PAGE_SNAPSHOT', ...document, expectedVisitToken: message.expectedVisitToken, requireExerciseCapture: message.requireExerciseCapture === true }, expectedEpoch);
        if (!response?.ok || !response.snapshot) throw Object.assign(new Error(response?.error || 'Не удалось прочитать страницу.'), { code: response?.code });
        if (message.expectedUrl && !sameMaterialPage(message.expectedUrl, response.snapshot.url)) throw new Error('Раздел изменился во время сохранения.');
        let dropped = false, reason = '', retained;
        await updateForRun(tabId, state => {
          if (message.requireExerciseCapture && response.snapshot.route?.kind === 'lesson' && !hasExerciseCapture(state.captures, response.snapshot.url)) {
            throw Object.assign(new Error('Исходные задания текущего раздела ещё не подтверждены. Снимок не сохранён.'), { code: 'author_data_missing' });
          }
          const before = state.dropped || 0;
          const next = appendSnapshot(state, response.snapshot);
          dropped = (next.dropped || 0) > before;
          if (dropped) reason = next.warnings?.at(-1) || 'Достигнут лимит локального хранения.';
          // The collector checks earlier capture losses from this reply instead
          // of requesting a recomputed summary after every page.
          retained = { dropped: next.dropped || 0,
            ...(typeof response.snapshot.capturedAt === 'string' && Number.isFinite(Date.parse(response.snapshot.capturedAt)) ? { capturedAt: response.snapshot.capturedAt } : {}),
            ...(next.warnings?.length ? { warning: next.warnings.at(-1) } : {}) };
          if (response.snapshot.route?.kind === 'lesson') {
            retained.authorData = hasExerciseCapture(next.captures, response.snapshot.url);
          }
          return next;
        });
        if (!dropped && message.expectedDocumentToken) {
          await sourceNavigation.complete(tabId, response.snapshot.url);
        }
        await notify(tabId);
        if (dropped) throw new Error(`Снимок не сохранён: ${reason}`);
        return { ok: true, snapshotUrl: message.expectedUrl ? navigationUrl(response.snapshot.url) : response.snapshot.url,
          savedSnapshotUrl: sanitizeUrl(response.snapshot.url), retained };
      }
      case 'GET_NAVIGATION': {
        if (message.transitionId) {
          if (!lease) throw stale();
          await sourceNavigation.validate({ tabId, ownerTabId: senderTabId, collectionId: lease.collectionId,
            workspaceId: workspace?.workspaceId, bookKey: workspace?.bookKey || lease.bookKey }, message.transitionId);
        }
        const expectedUrl = message.expectedUrl;
        const guarded = expectedUrl !== undefined;
        const changed = () => Object.assign(new Error('Исходная вкладка перешла на другую страницу. Откройте нужную книгу и нажмите значок расширения.'), { code: 'source_changed' });
        const current = await source(tabId);
        if (guarded && !sameMaterialPage(expectedUrl, current.url)) throw changed();
        const document = message.expectedDocumentToken !== undefined
          ? { expectedDocumentToken: requireDocumentToken(message.expectedDocumentToken) } : {};
        assertPreflight();
        const response = await sendSource(tabId, { type: 'MATERIAL_NAVIGATION', ...document, expectedVisitToken: message.expectedVisitToken,
          ...(message.sourceTimeoutMs !== undefined ? { sourceTimeoutMs: message.sourceTimeoutMs } : {}) }, expectedEpoch);
        assertPreflight();
        if (guarded) {
          // A source tab can change books while its content script is replying.
          // Never attach that reply's title to the previously selected URL.
          const latest = await source(tabId);
          if (!sameMaterialPage(expectedUrl, latest.url) ||
            response?.ok && !sameMaterialPage(expectedUrl, response.navigation?.url)) throw changed();
        }
        if (response?.ok && document.expectedDocumentToken) {
          const actual = requireDocumentToken(response.navigation?.documentToken);
          if (actual !== document.expectedDocumentToken) throw changed();
        }
        if (workspace && response?.ok && response.navigation?.kind === 'book' && sourceBookKey(response.navigation.url) === workspace.bookKey) {
          await catalogue.update(workspace.workspaceId, { book: { title: response.navigation.title || workspace.book?.title, rootUrl: response.navigation.url } });
        }
        if (response?.ok && response.navigation) await sourceNavigation.remember(tabId, response.navigation);
        return response;
      }
      case 'PREPARE_BOOK': {
        const current = await source(tabId);
        if (!lease || lease.ownerTabId !== senderTabId || !await enabled(tabId)) throw new Error('Сначала запустите сбор учебника.');
        if (!sameMaterialPage(message.expectedUrl, current.url) || !/^\/cabinet\/(?:school|teacher)\/materials\/book\/\d+\/content\/?$/.test(new URL(current.url).pathname)) throw new Error('Можно раскрыть только содержание выбранного учебника.');
        const response = await sendSource(tabId, { type: 'PREPARE_BOOK', expectedUrl: navigationUrl(current.url),
          expectedDocumentToken: requireDocumentToken(message.expectedDocumentToken),
          ...(message.sourceTimeoutMs !== undefined ? { sourceTimeoutMs: message.sourceTimeoutMs } : {}) }, expectedEpoch);
        if (response?.ok && response.navigation) await sourceNavigation.remember(tabId, response.navigation);
        return response;
      }
      case 'OPEN_MATERIAL_ITEM': {
        const current = await source(tabId);
        if (!await enabled(tabId)) throw new Error('Сначала включите сбор.');
        if (!sameMaterialPage(message.expectedUrl, current.url)) throw new Error('Исходная вкладка изменилась. Обход остановлен.');
        return await sourceNavigation.navigate({ tabId, ownerTabId: senderTabId, collectionId: lease.collectionId,
          workspaceId: workspace?.workspaceId, bookKey: workspace?.bookKey || sourceBookKey(current.url) },
        { type: 'OPEN_MATERIAL_ITEM', commandId: message.commandId, key: message.key, expectedUrl: navigationUrl(current.url),
          expectedDocumentToken: requireDocumentToken(message.expectedDocumentToken), expectedVisitToken: message.expectedVisitToken });
      }
      case 'OPEN_CONFIRMED_LESSON': {
        const current = await source(tabId);
        if (!await enabled(tabId) || !sameMaterialPage(message.expectedUrl, current.url)) {
          throw Object.assign(new Error('Исходная вкладка изменилась. Переход к уроку остановлен.'), { code: 'source_changed' });
        }
        if (typeof message.key !== 'string' || message.key.length > 1000 || message.url !== undefined) {
          throw Object.assign(new Error('Не подтверждён выбранный урок.'), { code: 'source_lesson_unconfirmed' });
        }
        return await sourceNavigation.navigate({ tabId, ownerTabId: senderTabId, collectionId: lease.collectionId,
          workspaceId: workspace?.workspaceId, bookKey: workspace?.bookKey || sourceBookKey(current.url) },
        { type: 'OPEN_CONFIRMED_LESSON', commandId: message.commandId, key: message.key, expectedUrl: navigationUrl(current.url),
          expectedDocumentToken: requireDocumentToken(message.expectedDocumentToken), expectedVisitToken: message.expectedVisitToken });
      }
      case 'NAVIGATE_SOURCE': {
        const current = await source(tabId);
        if (!await enabled(tabId) || !sameMaterialPage(current.url, message.expectedUrl) || !isSourceUrl(message.url)) throw new Error('Переход вне текущей книги запрещён.');
        const target = new URL(message.url);
        const previous = new URL(current.url);
        const reloadSection = message.url === message.expectedUrl && sameMaterialPage(current.url, target.href) &&
          /^\/lesson-editor\/book\/\d+\/lesson\/\d+(?:\/section\/(?:\d+|for-homework))?\/?$/.test(previous.pathname);
        const book = previous.pathname.match(/\/book\/([^/]+)/)?.[1];
        if (!reloadSection && (!book || target.origin !== previous.origin || target.pathname.match(/\/book\/([^/]+)/)?.[1] !== book ||
          !/^\/cabinet\/(?:school|teacher)\/materials\/book\/[^/]+\/content\/?$/.test(target.pathname) || target.search || target.hash)) throw new Error('Разрешён только возврат к содержанию текущей книги.');
        return await sourceNavigation.navigate({ tabId, ownerTabId: senderTabId, collectionId: lease.collectionId,
          workspaceId: workspace?.workspaceId, bookKey: workspace?.bookKey || sourceBookKey(current.url) },
        { type: 'NAVIGATE_SOURCE', commandId: message.commandId, expectedUrl: navigationUrl(current.url),
          expectedDocumentToken: requireDocumentToken(message.expectedDocumentToken), url: target.href,
          reload: reloadSection || current.url === target.href, ...(message.expectedVisitToken !== undefined ? { expectedVisitToken: message.expectedVisitToken } : {}) });
      }
      case 'SAVE_COLLECTION': {
        const report = message.collection;
        if (!report || !['running', 'finished', 'failed', 'cancelled'].includes(report.status) || new TextEncoder().encode(JSON.stringify(report)).length > 16 * 1024 * 1024) throw new Error('Недопустимый отчёт обхода.');
        await updateForRun(tabId, state => ({ ...state, collection: redactSensitive(report) }));
        if (workspace) await catalogue.update(workspace.workspaceId, { state: await readWorkspace(storageId) });
        await notify(tabId);
        return { ok: true };
      }
      case 'CLEAR_CAPTURE': {
        await stopCapture(tabId, expectedEpoch);
        if (inlineRun && resetStored) {
          const state = await resetStored(storageId, { book: workspace.book });
          assertEpoch(tabId, expectedEpoch);
          workspaces.set(storageId, state);
          summaries.delete(storageId);
        } else {
          await updateForRun(tabId, () => ({ ...createWorkspace(storageId), ...(workspace?.book ? { book: workspace.book } : {}) }));
        }
        inventories.delete(storageId);
        if (inlineRun) await problemReports.clear(workspace.workspaceId).catch(() => {});
        await notify(tabId);
        return { ok: true };
      }
      default: throw new Error('Неизвестная команда.');
    }
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (!message || typeof message.type !== 'string' || message.type === 'STATE_CHANGED') return false;
    if (['DIAGNOSTIC_RUN_LIST', 'DIAGNOSTIC_RUN_REPORT'].includes(message.type)) {
      const validPage = sender.id === chrome.runtime.id && (sender.frameId == null || sender.frameId === 0) &&
        sender.url?.split('#')[0] === chrome.runtime.getURL('src/ui/diagnostics.html');
      if (!validPage) { respond({ ok: false }); return false; }
      const result = message.type === 'DIAGNOSTIC_RUN_LIST' ? journal.list().then(runs => ({ ok: true, runs }))
        : journal.get(message.runId).then(row => ({ ok: true, report: journalReport(row) }));
      result.then(respond, () => respond({ ok: false }));
      return true;
    }
    const dispatch = scoped => {
      const key = isSource(sender) ? sender.tab.id : scoped.tabId || 0;
      const expectedEpoch = epochOf(key);
      return enqueue(key, () => handle(scoped, sender, expectedEpoch));
    };
    const operation = sourceOriginsReady.then(async () => {
      if (/^OFFSCREEN_EXPORT_(?:REQUEST|PROGRESS|DIAGNOSTIC|DONE)$/.test(message.type)) return downloads.receive(message, sender);
      if (isInlineExporterCommand(message.type)) return inlineExporter.handle(message, sender);
      return message.workspaceId && !Number.isInteger(message.tabId)
      ? catalogue.get(message.workspaceId).then(workspace => dispatch({ ...message, tabId: workspace?.sourceTabId }))
      : dispatch(message);
    });
    operation.then(respond, error => respond({ ok: false, error: error.message || 'Не удалось выполнить действие.',
      ...(error.code ? { code: error.code } : {}),
      ...(exporterBindingDiagnostic(error.binding) ? { binding: exporterBindingDiagnostic(error.binding) } : {}),
      ...(navigationErrorCode(error.networkError) ? { networkError: navigationErrorCode(error.networkError) } : {}),
      ...(navigationUrl(error.expectedUrl) ? { expectedUrl: navigationUrl(error.expectedUrl) } : {}),
      ...(navigationUrl(error.observedUrl) ? { observedUrl: navigationUrl(error.observedUrl) } : {}),
      ...(navigationDiagnostic(error.navigation) ? { navigation: navigationDiagnostic(error.navigation) } : {}),
      ...(Number.isSafeInteger(error.attempt) && error.attempt > 0 && error.attempt <= 3 ? { attempt: error.attempt } : {}) }));
    return true;
  });
}

if (globalThis.chrome?.runtime?.id) installBackground(globalThis.chrome);

import assert from 'node:assert/strict';
import test from 'node:test';
import { installBackground } from '../src/background.js';
import { createExporterContextFixture } from './exporter-context-fixture.js';
import { createBookWorkspaces } from '../src/lib/book-workspaces.js';
import { createWorkspace } from '../src/lib/state.js';

const bookUrl = id => `https://progressme.ru/cabinet/school/materials/book/${id}/content`;
const dashboardUrl = (workspaceId, tabId = 7) => `chrome-extension://test-extension/exporter.html?workspace=${workspaceId}&tab=${tabId}`;
function fixture({ records = new Map(), sessions = {}, completedDownloads = new Map(), sourceReply, beforeRead = async () => {} } = {}) {
  let listener, clicked, removed;
  const tabs = new Map([[7, { id: 7, url: bookUrl(71), documentId: 'source-document-7' }],
    [8, { id: 8, url: bookUrl(81), documentId: 'source-document-8' }],
    [99, { id: 99, url: 'chrome-extension://test-extension/exporter.html?tab=7' }]]);
  const created = [], updated = [], notifications = [], toggles = [], badges = [];
  let nextTab = 200;
  const chrome = {
    runtime: { id: 'test-extension', getURL: value => `chrome-extension://test-extension/${value}`,
      onMessage: { addListener: callback => { listener = callback; } }, sendMessage: async value => notifications.push(value) },
    storage: { session: { get: async key => key === null ? structuredClone(sessions) : ({ [key]: sessions[key] }), set: async values => Object.assign(sessions, structuredClone(values)), remove: async key => { delete sessions[key]; } } },
    downloads: { search: async ({ id }) => completedDownloads.has(id) ? [completedDownloads.get(id)] : [] },
    action: { onClicked: { addListener: callback => { clicked = callback; } },
      setBadgeText: async value => badges.push(value), setTitle: async () => {}, setBadgeBackgroundColor: async () => {} },
    webNavigation: { async getFrame({ tabId }) {
      const tab = tabs.get(tabId);
      return tab && { url: tab.url, documentId: tab.documentId, documentLifecycle: 'active' };
    } },
    tabs: { onRemoved: { addListener: callback => { removed = callback; } }, onUpdated: { addListener() {} },
      get: async id => { if (!tabs.has(id)) throw new Error('Closed tab'); return tabs.get(id); },
      create: async ({ url }) => { const tab = { id: ++nextTab, url }; tabs.set(tab.id, tab); created.push(tab); return tab; },
      update: async (id, patch) => { Object.assign(tabs.get(id), patch); updated.push({ id, ...patch }); }, reload: async () => {},
      sendMessage: async (id, message) => {
        if (sourceReply) { const response = sourceReply(id, message); if (response !== undefined) return response; }
        if (message.type === 'INLINE_EXPORT_TOGGLE') { toggles.push(id); return { ok: true, visible: true }; }
        if (message.type === 'CAPTURE_START') return { ok: true, captureId: message.captureId };
        if (message.type === 'MATERIAL_NAVIGATION') return { ok: true, navigation: { kind: 'book', title: `Book ${id}`,
          url: tabs.get(id).url, documentToken: `fixture-document-${id}`, items: [] } };
        return { ok: true };
      } },
  };
  const withExporterDocument = createExporterContextFixture(chrome);
  function install() {
    installBackground(chrome, { readWorkspace: async id => { const result = structuredClone(records.get(id) || createWorkspace(id)); await beforeRead(id); return result; },
      updateWorkspace: async (id, update) => { const state = update(structuredClone(records.get(id) || createWorkspace(id))); records.set(id, state); return state; },
      listWorkspaces: async () => [...records].map(([storageId, state]) => ({ storageId, state })) });
  }
  install();
  const send = (message, senderId = 99) => new Promise(resolve => {
    const tab = tabs.get(senderId);
    const sender = { id: 'test-extension', url: tab.url, tab, frameId: 0,
      ...(tab.documentId ? { documentId: tab.documentId, documentLifecycle: 'active' } : {}) };
    listener(message, withExporterDocument(sender), resolve);
  });
  const catalogue = createBookWorkspaces({ storage: chrome.storage.session });
  return { catalogue, tabs, records, sessions, send, created, updated, notifications, toggles, badges, restart: install,
    inline(tabId = 7) { return send({ type: 'INLINE_EXPORT_STATUS' }, tabId); },
    click: tabId => clicked(tabs.get(tabId)),
    async resolve(tabId = 7, ownerId = 99) {
      await clicked(tabs.get(tabId));
      const binding = sessions['inline-exporter:' + tabId];
      assert.ok(binding, 'The toolbar can bind the panel to the book');
      const entry = await catalogue.get(binding.workspaceId);
      tabs.set(ownerId, { id: ownerId, url: dashboardUrl(entry.workspaceId, entry.sourceTabId) });
      return entry;
    },
    async remove(tabId) { tabs.delete(tabId); removed(tabId); for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); },
  };
}

test('retired dashboard discovery commands cannot open or rebind a workspace', async () => {
  const app = fixture();
  await app.click(7);
  const before = (await app.inline()).state;
  app.tabs.get(99).url = dashboardUrl(before.workspaceId);
  for (const type of ['RESOLVE_WORKSPACE', 'GET_SOURCE']) {
    const result = await app.send({ type, workspaceId: before.workspaceId, tabId: 7 });
    assert.equal(result.ok, false, type);
    assert.equal(result.error, 'Неизвестная команда.');
  }
  assert.deepEqual((await app.inline()).state, before);
  assert.equal(app.sessions['book-workspace-bindings-v1'][before.workspaceId].exporterTabId, undefined);
});

test('changing a source tab to book B retains book A and gives B a clean workspace', async () => {
  const first = { ...createWorkspace(7), collection: { rootUrl: bookUrl(71), title: 'Book A', status: 'finished' }, snapshots: [{ url: bookUrl(71), title: 'Book A' }] };
  const app = fixture({ records: new Map([[7, first]]) });
  const a = await app.resolve();
  app.tabs.get(7).url = bookUrl(81);
  const b = await app.resolve();
  assert.notEqual(a.workspaceId, b.workspaceId);
  const fresh = await app.send({ type: 'GET_STATE', tabId: 7, workspaceId: b.workspaceId });
  assert.equal(fresh.ok, true, fresh.error);
  assert.deepEqual(fresh.state.snapshots, []);
  app.tabs.get(99).url = dashboardUrl(a.workspaceId);
  const retained = await app.send({ type: 'GET_STATE', workspaceId: a.workspaceId, tabId: 7 });
  assert.deepEqual(retained.state.snapshots, first.snapshots);
  assert.deepEqual(app.records.get(7), first);
  const refused = await app.send({ type: 'BEGIN_COLLECTION', tabId: 7, workspaceId: a.workspaceId });
  assert.equal(refused.code, 'source_changed');
  assert.match(refused.error, /нажмите значок расширения/);
});

test('a workspace opened from a lesson exposes its pinned book key before its contents are known', async () => {
  const app = fixture();
  app.tabs.get(7).url = 'https://progressme.ru/lesson-editor/book/71/lesson/5/section/6';
  const resolved = await app.resolve();
  assert.equal(resolved.book, null);
  assert.equal(resolved.bookKey, 'https://progressme.ru/book/71');
  app.tabs.get(7).url = bookUrl(81);
  const next = await app.resolve();
  assert.notEqual(next.workspaceId, resolved.workspaceId);
  const retained = await app.catalogue.get(resolved.workspaceId);
  assert.equal(retained.bookKey, 'https://progressme.ru/book/71');
});

async function replaceFromPanel(app, workspaceId) {
  const started = await app.send({ type: 'INLINE_EXPORT_START', workspaceId, mode: 'new', confirmReset: true }, 7);
  assert.equal(started.ok, true, started.error);
  for (let i = 0; i < 20; i++) {
    if (!(await app.inline()).state.canStop) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail('The fixture collection did not finish after capture start failed');
}

const failCaptureStart = (_id, message) =>
  message.type === 'CAPTURE_START' ? { ok: false, error: 'Fixture disconnected after clearing' } : undefined;

test('confirmed replacement of book B clears its pages and retains book A in the same tab', async () => {
  const first = { ...createWorkspace(7), collection: { rootUrl: bookUrl(71), title: 'Book A', status: 'finished' }, snapshots: [{ url: bookUrl(71), title: 'Book A' }] };
  const app = fixture({ records: new Map([[7, first]]), sourceReply: failCaptureStart });
  await app.resolve();
  app.tabs.get(7).url = bookUrl(81);
  const b = await app.resolve();
  app.records.set(b.storageId, { ...createWorkspace(b.storageId), snapshots: [{ url: bookUrl(81), title: 'Old B' }],
    warnings: ['Old B warning'] });
  const unconfirmed = await app.send({ type: 'INLINE_EXPORT_START', workspaceId: b.workspaceId, mode: 'new' }, 7);
  assert.equal(unconfirmed.code, 'confirmation_required');
  assert.equal(app.records.get(b.storageId).snapshots.length, 1);
  await replaceFromPanel(app, b.workspaceId);
  assert.deepEqual(app.records.get(7), first);
  assert.deepEqual(app.records.get(b.storageId).snapshots, []);
  assert.equal(app.records.get(b.storageId).warnings.includes('Old B warning'), false);
});

test('different source books can hold independent leases and a scoped book survives source closure', async () => {
  const app = fixture();
  const a = await app.resolve(7);
  assert.equal((await app.send({ type: 'BEGIN_COLLECTION', tabId: 7, workspaceId: a.workspaceId })).ok, true);
  app.tabs.set(100, { id: 100, url: 'chrome-extension://test-extension/exporter.html?tab=8' });
  const b = await app.resolve(8, 100);
  assert.equal((await app.send({ type: 'BEGIN_COLLECTION', tabId: 8, workspaceId: b.workspaceId }, 100)).ok, true);
  assert.equal(app.sessions['collection:7'].workspaceId, a.workspaceId);
  assert.equal(app.sessions['collection:8'].workspaceId, b.workspaceId);
  await app.remove(7);
  const retained = await app.send({ type: 'GET_STATE', workspaceId: a.workspaceId, tabId: 7 });
  assert.equal(retained.ok, true, retained.error);
  assert.equal(app.sessions['collection:8'].workspaceId, b.workspaceId);
});

test('repeated extension clicks reopen the same in-book panel without creating tabs', async () => {
  const app = fixture();
  await app.click(7);
  const first = await app.inline();
  await app.click(7);
  const second = await app.inline();
  assert.equal(first.visible, true);
  assert.equal(second.state.workspaceId, first.state.workspaceId);
  assert.deepEqual(app.toggles, [7, 7]);
  assert.equal(app.created.length, 0);
});

test('reopening a closed source restores its workspace in the new book tab', async () => {
  const retained = { ...createWorkspace(7), book: { title: 'Retained book', rootUrl: bookUrl(71) }, snapshots: [{ url: bookUrl(71) }] };
  const app = fixture({ records: new Map([[7, retained]]) });
  await app.click(7);
  const first = await app.inline();
  await app.remove(7);
  app.tabs.get(8).url = bookUrl(71);
  await app.click(8);
  const next = await app.inline(8);
  assert.equal(next.visible, true);
  assert.equal(next.state.workspaceId, first.state.workspaceId);
  assert.equal(next.state.requiresConfirmation, true);
  assert.equal(next.state.canStart, true);
  assert.deepEqual(app.records.get(7).snapshots, retained.snapshots);
  assert.deepEqual(app.toggles, [7, 8]);
  assert.equal(app.created.length, 0);
});

test('opening another book in the same tab binds its own panel and preserves the first book', async () => {
  const first = { ...createWorkspace(7), collection: { rootUrl: bookUrl(71), title: 'Book A', status: 'finished' }, snapshots: [{ url: bookUrl(71), title: 'Book A' }] };
  const app = fixture({ records: new Map([[7, first]]) });
  await app.click(7);
  const a = await app.inline();
  app.tabs.get(7).url = bookUrl(81);
  assert.equal((await app.inline()).visible, false);
  await app.click(7);
  const b = await app.inline();
  assert.equal(b.visible, true);
  assert.notEqual(a.state.workspaceId, b.state.workspaceId);
  assert.equal(b.state.requiresConfirmation, false);
  app.tabs.get(7).url = bookUrl(71);
  await app.click(7);
  const restored = await app.inline();
  assert.equal(restored.state.workspaceId, a.state.workspaceId);
  assert.equal(restored.state.requiresConfirmation, true);
  assert.deepEqual(app.records.get(7), first);
  assert.equal(app.created.length, 0);
});

test('two inline panels create independent leases owned by their book tabs', async () => {
  let allowCapture, bothCapturesStarted, count = 0;
  const captureGate = new Promise(resolve => { allowCapture = resolve; });
  const capturesStarted = new Promise(resolve => { bothCapturesStarted = resolve; });
  const app = fixture({ sourceReply(_id, message) {
    if (message.type !== 'CAPTURE_START') return;
    if (++count === 2) bothCapturesStarted();
    return captureGate;
  } });
  await app.click(7);
  await app.click(8);
  assert.equal(app.created.length, 0);
  const aWorkspaceId = (await app.inline(7)).state.workspaceId;
  const bWorkspaceId = (await app.inline(8)).state.workspaceId;
  assert.notEqual(aWorkspaceId, bWorkspaceId);
  try {
    const starts = await Promise.all([
      app.send({ type: 'INLINE_EXPORT_START', mode: 'new', workspaceId: aWorkspaceId }, 7),
      app.send({ type: 'INLINE_EXPORT_START', mode: 'new', workspaceId: bWorkspaceId }, 8),
    ]);
    for (const result of starts) assert.equal(result.ok, true, result.error);
    await capturesStarted;
    assert.equal(app.sessions['collection:7'].workspaceId, aWorkspaceId);
    assert.equal(app.sessions['collection:8'].workspaceId, bWorkspaceId);
    assert.equal(app.sessions['collection:7'].ownerTabId, 7);
    assert.equal(app.sessions['collection:8'].ownerTabId, 8);
  } finally {
    allowCapture({ ok: false, code: 'source_disconnected', error: 'Fixture disconnected' });
  }
});

test('the removed book-picker command does not expose a saved-book list', async () => {
  const app = fixture();
  await app.resolve();
  const result = await app.send({ type: 'LIST_WORKSPACES', tabId: 7 });
  assert.equal(result.ok, false);
  assert.equal(result.workspaces, undefined);
});

test('simultaneous icon clicks keep the same inline workspace', async () => {
  const app = fixture();
  await Promise.all([app.click(7), app.click(7)]);
  assert.equal((await app.inline()).visible, true);
  assert.equal(Object.keys(app.sessions).filter(key => key.startsWith('inline-exporter:')).length, 1);
  assert.equal(app.created.length, 0);
});

test('toolbar connection failures inform users without opening a fallback tab', async () => {
  const app = fixture({ sourceReply: (_id, message) => message.type === 'INLINE_EXPORT_TOGGLE' ? { ok: false } : undefined });
  await app.click(7);
  assert.equal((await app.inline()).visible, false);
  assert.equal(app.created.length, 0);
  assert.ok(app.badges.some(({ tabId, text }) => tabId === 7 && text));

  app.tabs.get(8).url = 'https://progressme.ru/cabinet/school/materials';
  await app.click(8);
  assert.equal(app.created.length, 0);
  assert.ok(app.badges.some(({ tabId, text }) => tabId === 8 && text));
});

test('workspace reads reject a dashboard that names a different workspace', async () => {
  const app = fixture();
  const a = await app.resolve(7);
  app.tabs.get(7).url = bookUrl(81);
  const b = await app.resolve(7);
  const response = await app.send({ type: 'GET_STATE', tabId: 7, workspaceId: a.workspaceId });
  assert.equal(response.ok, false);
  assert.notEqual(a.workspaceId, b.workspaceId);
});

test('a dashboard message can no longer record a ZIP as saved', async () => {
  const app = fixture();
  const a = await app.resolve(7);
  const state = (await app.send({ type: 'GET_STATE', workspaceId: a.workspaceId, tabId: 7 })).state;
  const response = await app.send({ type: 'RECORD_DOWNLOAD_RESULT', workspaceId: a.workspaceId, tabId: 7,
    revision: state.exportRevision || 0, loaded: 3, missing: 0 });
  assert.equal(response.ok, false);
  assert.equal(response.error, 'Неизвестная команда.');
  assert.deepEqual((await app.send({ type: 'GET_STATE', workspaceId: a.workspaceId, tabId: 7 })).state, state);
});

test('Chrome-confirmed ZIP persists per book, rejects old revisions, and survives clearing another book', async () => {
  const completedDownloads = new Map();
  const retained = { ...createWorkspace(7), book: { rootUrl: bookUrl(71), title: 'Book A' }, exportRevision: 4 };
  const app = fixture({ completedDownloads, records: new Map([[7, retained]]), sourceReply: failCaptureStart });
  const a = await app.resolve(7);
  const readBook = async () => (await app.send({ type: 'GET_STATE', workspaceId: a.workspaceId, tabId: 7 })).state;
  const revision = (await readBook()).exportRevision || 0;
  await app.click(7);

  async function recoverCompletedDownload(downloadId, loaded, missing) {
    app.sessions['book-download:' + a.workspaceId] = {
      id: 'zip-' + downloadId, kind: 'zip', workspaceId: a.workspaceId, storageId: 7, tabId: 7,
      downloadId, view: { status: 'saving' }, result: { revision, loaded, missing },
    };
    completedDownloads.set(downloadId, { id: downloadId, state: 'complete' });
    app.restart();
    return (await app.inline()).state.download;
  }

  assert.equal((await recoverCompletedDownload(1, 3, 0)).status, 'finished');
  const saved = await readBook();
  assert.equal(saved.downloadResult.loaded, 3);
  assert.equal(saved.downloadResult.missing, 0);
  assert.equal(saved.exportRevision, revision + 1);

  const stale = await recoverCompletedDownload(2, 1, 1);
  assert.equal(stale.status, 'finished');
  assert.match(stale.detail, /Не удалось обновить отметку о скачивании/);
  assert.deepEqual(await readBook(), saved);

  app.tabs.get(7).url = bookUrl(81);
  const b = await app.resolve(7);
  await replaceFromPanel(app, b.workspaceId);
  assert.equal(app.records.get(b.storageId).downloadResult, undefined);
  app.tabs.get(99).url = dashboardUrl(a.workspaceId);
  assert.deepEqual((await readBook()).downloadResult, saved.downloadResult);
});

test('the panel rejects replacing A while the same tab collects B and preserves both books', async () => {
  const first = { ...createWorkspace(7), collection: { rootUrl: bookUrl(71), title: 'Book A', status: 'finished' }, snapshots: [{ url: bookUrl(71), title: 'Book A' }] };
  const app = fixture({ records: new Map([[7, first]]) });
  const a = await app.resolve(7);
  app.tabs.get(7).url = bookUrl(81);
  const b = await app.resolve(7);
  const run = await app.send({ type: 'BEGIN_COLLECTION', tabId: 7, workspaceId: b.workspaceId, requestId: 'book-b-run' });
  assert.equal(run.ok, true, run.error);
  const started = await app.send({ type: 'START_CAPTURE', tabId: 7, workspaceId: b.workspaceId, collectionId: run.collectionId });
  assert.equal(started.ok, true, started.error);
  const refused = await app.send({ type: 'INLINE_EXPORT_START', workspaceId: a.workspaceId, mode: 'new', confirmReset: true }, 7);
  assert.equal(refused.ok, false);
  assert.equal(app.sessions['collection:7'].collectionId, run.collectionId);
  assert.equal(app.sessions['capture-id:7'], started.captureId);
  assert.deepEqual(app.records.get(7).snapshots, first.snapshots);
});

test('pending scoped reads complete before collection replacement and cannot restore its old pages', async () => {
  let block = false, started, release;
  const reading = new Promise(resolve => { started = resolve; });
  const app = fixture({ beforeRead: async id => {
    if (block && typeof id === 'string') { block = false; started(); await new Promise(resolve => { release = resolve; }); }
  } });
  const selected = await app.resolve(7);
  app.records.set(selected.workspaceId, { ...createWorkspace(selected.workspaceId), snapshots: [{ url: bookUrl(71), title: 'Old data' }] });
  const run = await app.send({ type: 'BEGIN_COLLECTION', tabId: 7, workspaceId: selected.workspaceId });
  assert.equal(run.ok, true, run.error);
  block = true;
  const old = app.send({ type: 'GET_STATE', tabId: 7, workspaceId: selected.workspaceId });
  await reading;
  const reset = app.send({ type: 'CLEAR_CAPTURE', tabId: 7, workspaceId: selected.workspaceId, collectionId: run.collectionId });
  release();
  assert.equal((await old).state.snapshots.length, 1);
  assert.equal((await reset).ok, true);
  assert.deepEqual((await app.send({ type: 'GET_STATE', tabId: 7, workspaceId: selected.workspaceId })).state.snapshots, []);
});

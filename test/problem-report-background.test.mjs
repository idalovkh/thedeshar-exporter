import assert from 'node:assert/strict';
import test from 'node:test';
import { installBackground } from '../src/background.js';
import { createExporterContextFixture } from './exporter-context-fixture.js';
import { createProblemReportStore } from '../src/lib/problem-report-store.js';
import { createWorkspace } from '../src/lib/state.js';

const at = '2026-11-11T20:54:00.000Z';
const book = { title: 'Учебник', rootUrl: 'https://progressme.ru/cabinet/school/materials/book/71/content' };
const owner = id => ({ id: 'extension', url: 'chrome-extension://extension/exporter.html?tab=7',
  tab: { id, url: 'chrome-extension://extension/exporter.html?tab=7' } });
const sourceSender = { id: 'extension', url: book.rootUrl, frameId: 0, tab: { id: 7, url: book.rootUrl } };
function harness({ failCaptureStart = false } = {}) {
  const sessions = {};
  const records = new Map([[7, { ...createWorkspace(7), exportRevision: 42,
    collection: { status: 'finished', title: book.title, rootUrl: book.rootUrl,
      diagnostics: { version: 1, extensionVersion: '0.3.21', omittedEvents: 3,
        events: [{ at, stage: 'finish', status: 'finished' }] } } }]]);
  const tabs = new Map([[7, { id: 7, url: book.rootUrl }], [99, owner(99).tab], [100, owner(100).tab]]);
  let listener, clicked, writes = 0, failReportRemoval = false;
  const chrome = {
    runtime: { id: 'extension', getURL: path => `chrome-extension://extension/${path}`,
      onMessage: { addListener: callback => { listener = callback; } }, sendMessage: async () => {} },
    storage: { session: { get: async key => ({ [key]: structuredClone(sessions[key]) }),
      set: async value => Object.assign(sessions, structuredClone(value)), remove: async key => {
        if (failReportRemoval && key.startsWith('problem-report:')) throw new Error('Session storage unavailable');
        delete sessions[key];
      } } },
    action: { onClicked: { addListener(fn) { clicked = fn; } } },
    webNavigation: { async getFrame({ tabId }) {
      const tab = tabs.get(tabId);
      return tab && { url: tab.url, documentId: 'fixture-source-' + tabId };
    } },
    tabs: { onRemoved: { addListener() {} }, onUpdated: { addListener() {} },
      get: async id => { if (!tabs.has(id)) throw new Error('Closed'); return tabs.get(id); },
      create: async () => {}, sendMessage: async (id, message) =>
        failCaptureStart && message.type === 'CAPTURE_START' ? { ok: false, error: 'Fixture disconnected' } : {
          ok: true, visible: true, captureId: message.captureId,
          navigation: { kind: 'book', url: tabs.get(id)?.url, title: book.title, documentToken: 'fixture-document-7' },
        } },
  };
  const withExporterDocument = createExporterContextFixture(chrome);
  const install = () => installBackground(chrome, {
    listWorkspaces: async () => [...records].map(([storageId, state]) => ({ storageId, state })),
    readWorkspace: async id => records.get(id) || createWorkspace(id),
    updateWorkspace: async (id, updater) => { writes++; const state = updater(records.get(id) || createWorkspace(id)); records.set(id, state); return state; },
  });
  install();
  const store = createProblemReportStore({ sessionStorage: chrome.storage.session });
  return { records, sessions, tabs, store, restart: install,
    click: id => clicked(tabs.get(id)),
    inline(id, message = { type: 'INLINE_EXPORT_STATUS' }) {
      const tab = tabs.get(id);
      return this.send(message, {
        ...sourceSender, tab, url: tab.url, documentId: 'fixture-source-' + id,
      });
    },
    seedReport: (kind = 'download', ownerTabId = 99) => store.begin(7, {
      kind, ownerTabId, book, collectionDiagnostics: records.get(7).collection?.diagnostics,
    }), failReportRemoval: () => { failReportRemoval = true; }, get writes() { return writes; },
    send: (message, sender = owner(99)) => new Promise(resolve => {
      const pending = listener({ tabId: 7, ...message }, withExporterDocument(sender), resolve);
      if (!pending) resolve(undefined);
    }) };
}

test('the current panel recovers safe diagnostic facts after reopening a book on a new tab', async () => {
  const app = harness();
  const begun = await app.seedReport();
  await app.store.append(7, { reportId: begun.reportId, attemptId: begun.attemptId, ownerTabId: 99,
    events: [{ at, stage: 'files', status: 'failed', assetId: 'asset-0001', reason: 'unsupported_content_type',
      url: 'https://cdn.example.org/file.jpg?token=secret', mimeType: 'text/html', body: 'private body' }] });
  app.tabs.delete(7);
  app.tabs.set(8, { id: 8, url: book.rootUrl });
  app.restart();
  await app.click(8);
  const { state } = await app.inline(8);
  assert.equal(state.hasReport, true);
  const read = await app.store.get(state.workspaceId);
  assert.equal(read.reportId, begun.reportId);
  assert.equal(read.attemptId, begun.attemptId);
  assert.equal(read.report.downloadSummary.failed, 1);
  assert.equal(read.report.collection.omittedEvents, 3);
  assert.equal(read.report.events.some(event => event.stage === 'finish' && event.status === 'finished'), true);
  assert.doesNotMatch(JSON.stringify(read.report), /secret|private body/);
  assert.equal(app.writes, 0);
  assert.equal(app.records.get(7).exportRevision, 42);
});

test('retired report write commands cannot change saved diagnostics, even for the active collection owner', async () => {
  const app = harness();
  const lease = await app.send({ type: 'BEGIN_COLLECTION' });
  assert.equal(lease.ok, true);
  const saved = await app.seedReport('collection');
  const before = await app.store.get(7);
  const writes = app.writes;
  for (const sender of [owner(99), owner(100), sourceSender, { ...owner(99), id: 'foreign-extension' }]) {
    for (const message of [
      { type: 'BEGIN_PROBLEM_REPORT', kind: 'collection', book },
      { type: 'BEGIN_PROBLEM_REPORT', kind: 'download', book },
      { type: 'APPEND_PROBLEM_EVENTS', ...saved, events: [{ at, stage: 'files', status: 'failed' }] },
    ]) {
      assert.equal((await app.send(message, sender)).ok, false, message.type);
    }
  }
  assert.deepEqual(await app.store.get(7), before);
  assert.equal(app.writes, writes);
});

test('the retired report command cannot read the saved report', async () => {
  const app = harness();
  const saved = await app.seedReport();
  for (const sender of [owner(99), sourceSender, { ...owner(99), id: 'foreign-extension' }]) {
    const result = await app.send({ type: 'GET_PROBLEM_REPORT' }, sender);
    assert.equal(result.ok, false);
    assert.equal(result.report, undefined);
  }
  assert.equal((await app.store.get(7)).reportId, saved.reportId);
});

test('a legacy report for a different book cannot make diagnostics available in the current panel', async () => {
  const app = harness();
  const otherBook = { ...book, rootUrl: book.rootUrl.replace('/71/', '/72/') };
  const report = await app.store.begin(7, { kind: 'download', ownerTabId: 99, book: otherBook });
  await app.store.append(7, { ...report, ownerTabId: 99,
    events: [{ at, stage: 'files', status: 'failed', assetId: 'asset-1' }] });
  await app.click(7);
  const { state } = await app.inline(7);
  assert.equal(state.hasReport, false);
  assert.equal(await app.store.get(state.workspaceId), null);
  assert.equal((await app.store.get(7)).reportId, report.reportId);
});

test('a confirmed fresh collection clears the adopted report without resurrecting it after restart', async () => {
  const app = harness({ failCaptureStart: true });
  app.records.get(7).snapshots = [{ url: book.rootUrl }];
  const report = await app.seedReport();
  await app.store.append(7, { ...report, ownerTabId: 99,
    events: [{ at, stage: 'files', status: 'failed', assetId: 'asset-1' }] });
  await app.click(7);
  const { state } = await app.inline(7);
  const { workspaceId } = state;
  assert.equal(state.hasReport, true);
  assert.equal((await app.inline(7, { type: 'INLINE_EXPORT_START', mode: 'new', workspaceId })).code, 'confirmation_required');
  assert.equal((await app.store.get(workspaceId)).reportId, report.reportId);
  assert.equal((await app.inline(7, { type: 'INLINE_EXPORT_START', mode: 'new', workspaceId, confirmReset: true })).ok, true);
  for (let i = 0; i < 20 && (await app.inline(7)).state.canStop; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal((await app.inline(7)).state.canStop, false);
  assert.equal(await app.store.get(workspaceId), null);
  app.restart();
  await app.click(7);
  assert.equal(await app.store.get(workspaceId), null);
});

test('clearing a legacy collection keeps its report until storage clears it and rejects late events', async () => {
  const app = harness();
  const lease = await app.send({ type: 'BEGIN_COLLECTION' });
  const report = await app.seedReport('collection');
  assert.equal((await app.send({ type: 'CLEAR_CAPTURE', collectionId: lease.collectionId })).ok, true);
  assert.equal((await app.store.get(7)).reportId, report.reportId);
  await app.store.clear(7);
  assert.equal(await app.store.get(7), null);
  await assert.rejects(app.store.append(7, { ...report, ownerTabId: 99, events: [] }), { code: 'stale_problem_report' });
});

test('a diagnostic cleanup failure does not prevent confirmed replacement of the book', async () => {
  const app = harness({ failCaptureStart: true });
  app.records.get(7).snapshots = [{ url: book.rootUrl }];
  const report = await app.seedReport();
  app.failReportRemoval();
  await app.click(7);
  const { state: { workspaceId } } = await app.inline(7);
  assert.equal((await app.inline(7, { type: 'INLINE_EXPORT_START', mode: 'new', workspaceId, confirmReset: true })).ok, true);
  for (let i = 0; i < 20 && (await app.inline(7)).state.canStop; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal((await app.inline(7)).state.canStop, false);
  assert.deepEqual(app.records.get(7).snapshots, []);
  assert.equal((await app.store.get(workspaceId)).reportId, report.reportId, 'The failed removal leaves the stored copy intact');
});

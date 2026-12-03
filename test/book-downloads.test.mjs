import assert from 'node:assert/strict';
import test from 'node:test';
import { createBookDownloads } from '../src/lib/book-downloads.js';

const sleep = () => new Promise(resolve => setImmediate(resolve));
const workspace = { workspaceId: 'book-1', sourceTabId: 7, storageId: 7, bookKey: 'https://progressme.ru/book/1' };
const data = { collection: { title: 'Book', rootUrl: 'https://progressme.ru/cabinet/school/materials/book/1/content' }, exportRevision: 4 };
function fixture() {
  const local = {}, session = {}, messages = [], recorded = [], items = new Map(), events = [];
  const root = 'chrome-extension://test/';
  const blob = 'blob:' + root + 'uuid';
  let opened = false, changed, allowed = false;
  const chrome = {
    runtime: { id: 'test', getURL: path => root + path, getManifest: () => ({ version: '1.2.0' }),
      getContexts: async () => opened ? [{}] : [], sendMessage: async message => {
        messages.push(message);
        return { ok: true, ...(message.type === 'OFFSCREEN_REPORT_START' ? { url: blob } : {}) };
      } },
    offscreen: { createDocument: async () => { opened = true; }, closeDocument: async () => { opened = false; } },
    permissions: { contains: async ({ origins }) => origins.every(origin => origin === 'https://progressme.ru/*' || allowed),
      request: () => { allowed = true; return Promise.resolve(true); } },
    downloads: { onChanged: { addListener: cb => { changed = cb; } },
      async download(options) { assert.equal(options.saveAs, true); const id = 11; items.set(id, { id, url: options.url, state: 'in_progress' }); return id; },
      search: async ({ id, url }) => [...items.values()].filter(item => id ? item.id === id : item.url === url),
      cancel: async id => { items.get(id).state = 'interrupted'; items.get(id).error = 'USER_CANCELED'; } },
    storage: { local: { get: async key => ({ [key]: local[key] }), set: async values => Object.assign(local, values),
      remove: async keys => { for (const key of keys) delete local[key]; } }, session: { get: async () => structuredClone(session), set: async values => Object.assign(session, structuredClone(values)),
      remove: async key => { delete session[key]; } } },
  };
  const create = options => createBookDownloads({ ...options, chrome, exportInfo: async () => ({ revision: 4 }),
    reports: { begin: async () => ({ reportId: 'r', attemptId: 'a' }), append: async (_, value) => events.push(value.events) },
    recordResult: async (_, result) => recorded.push(result), diagnosticReport: async () => ({ version: 2 }) });
  const sender = { id: 'test', url: root + 'offscreen.html' };
  return { create, chrome, sender, session, messages, items, recorded, events, blob, isOpen: () => opened,
    interrupt(error) { Object.assign(items.get(11), { state: 'interrupted', error }); changed({ id: 11, state: { current: 'interrupted' } }); },
    complete() { items.get(11).state = 'complete'; changed({ id: 11, state: { current: 'complete' } }); } };
}

test('Chrome completion records the verified ZIP exactly once after a worker restart and releases the file', async () => {
  const f = fixture();
  let flow = f.create();
  await flow.start('zip', workspace, data);
  const { jobId } = f.messages.find(message => message.type === 'OFFSCREEN_EXPORT_START');
  const done = { type: 'OFFSCREEN_EXPORT_DONE', jobId, status: 'ready', result: {
    url: f.blob, filename: 'book.zip', revision: 4, loaded: 2, missing: 0, originalImages: 0,
  } };
  await assert.rejects(flow.receive(done, { ...f.sender, tab: { id: 8 } }));
  assert.equal(f.items.size, 0);
  await flow.receive(done, f.sender);
  await sleep();
  assert.equal((await flow.status(workspace.workspaceId)).status, 'saving');
  assert.deepEqual(f.events.flat().filter(e => e.saveStep).map(e => e.saveStep), ['requested', 'accepted']);
  assert.equal(f.recorded.length, 0);
  flow = f.create();
  await flow.status(workspace.workspaceId);
  f.complete(); f.complete();
  await sleep();
  assert.equal((await flow.status(workspace.workspaceId)).status, 'finished');
  assert.equal(f.recorded.length, 1);
  assert.equal(f.isOpen(), false);
});

test('cancelling a report download leaves the collected book intact and permits retry', async () => {
  const f = fixture(), flow = f.create();
  await flow.start('report', workspace, data);
  await sleep();
  await flow.cancel(workspace.workspaceId);
  assert.equal((await flow.status(workspace.workspaceId)).status, 'cancelled');
  assert.equal(f.isOpen(), false);
  assert.deepEqual(f.recorded, []);
  await flow.start('report', workspace, data);
  await sleep();
  f.complete();
  await sleep();
  assert.equal((await flow.status(workspace.workspaceId)).status, 'finished');
  assert.deepEqual(f.recorded, []);
});

test('a missing offscreen job becomes retryable after interruption', async () => {
  const f = fixture();
  const first = f.create();
  await first.start('zip', workspace, data);
  const restored = f.create();
  assert.equal((await restored.status(workspace.workspaceId)).status, 'error');
  await restored.start('zip', workspace, data);
  assert.equal((await restored.status(workspace.workspaceId)).status, 'preparing');
});

test('ordered diagnostic batches are written together and oversized batches are refused', async () => {
  const f = fixture(), flow = f.create();
  await flow.start('zip', workspace, data);
  const { jobId } = f.messages.find(message => message.type === 'OFFSCREEN_EXPORT_START');
  const events = [{ stage: 'hydrate', status: 'started' }, { stage: 'hydrate', status: 'finished' }];
  const message = { type: 'OFFSCREEN_EXPORT_DIAGNOSTIC', jobId, events };
  await flow.receive(message, f.sender);
  assert.deepEqual(f.events, [events]);
  await assert.rejects(flow.receive({ ...message, events: Array(65).fill(events[0]) }, f.sender));
});

test('a worker restart after reporting completion releases the remaining temporary file', async () => {
  const f = fixture(), flow = f.create();
  await flow.start('report', workspace, data);
  await sleep();
  const stored = f.session['book-download:' + workspace.workspaceId];
  stored.view = { status: 'finished', title: 'Отчёт сохранён' };
  stored.releasePending = true;
  assert.equal(f.isOpen(), true);
  const recovered = f.create();
  assert.equal((await recovered.status(workspace.workspaceId)).status, 'finished');
  assert.equal(f.isOpen(), false);
  assert.equal(f.session['book-download:' + workspace.workspaceId].url, undefined);
});

const mediaOrigin = 'https://cdn.example.org/*';
const tab = { id: 7, url: data.collection.rootUrl };

async function prepareMediaPermissions(f, flow) {
  await flow.start('zip', workspace, data);
  const { jobId } = f.messages.findLast(message => message.type === 'OFFSCREEN_EXPORT_START');
  const origins = ['https://progressme.ru/*', mediaOrigin];
  const request = { type: 'OFFSCREEN_EXPORT_REQUEST', jobId, operation: 'CHECK_MEDIA_PERMISSIONS', payload: { origins } };
  assert.deepEqual(await flow.receive(request, f.sender), { ok: true, missing: [mediaOrigin] });
  await assert.rejects(flow.receive({ ...request, payload: { origins: ['https://*/*'] } }, f.sender));
  await assert.rejects(flow.receive({ ...request, payload: { origins: ['https://*.example.org/*'] } }, f.sender));
  await flow.receive({ type: 'OFFSCREEN_EXPORT_DONE', jobId, status: 'permission', origins: [mediaOrigin] }, f.sender);
  assert.equal((await flow.status(workspace.workspaceId)).status, 'permission');
  assert.equal(f.isOpen(), false);
  assert.equal(f.items.size, 0);
  assert.deepEqual(f.events.at(-1), [{ stage: 'permissions', status: 'failed', reason: 'permission_denied' }]);
}

test('rehydrated media pauses download and only the matching book toolbar requests its missing hosts', async () => {
  const f = fixture(), flow = f.create();
  const requests = [];
  const request = f.chrome.permissions.request;
  f.chrome.permissions.request = async fields => { requests.push(fields); return request(); };
  await prepareMediaPermissions(f, flow);
  assert.equal(flow.toolbarPermission({ ...tab, url: tab.url.replace('/1/', '/2/') }), null);
  await flow.toolbarPermission(tab);
  assert.deepEqual(requests, [{ origins: [mediaOrigin] }]);
  await flow.start('zip', workspace, data);
  assert.equal((await flow.status(workspace.workspaceId)).status, 'preparing');
  const { jobId } = f.messages.findLast(message => message.type === 'OFFSCREEN_EXPORT_START');
  assert.deepEqual(await flow.receive({ type: 'OFFSCREEN_EXPORT_REQUEST', jobId, operation: 'CHECK_MEDIA_PERMISSIONS',
    payload: { origins: [mediaOrigin] } }, f.sender), { ok: true, missing: [] });
});

test('a toolbar click on worker startup recovers the media request for that same book', async () => {
  const f = fixture();
  await prepareMediaPermissions(f, f.create());
  const flow = f.create();
  assert.equal(await flow.restoreToolbarPermission(tab), true);
  assert.equal((await flow.status(workspace.workspaceId)).status, 'ready');
});

test('saving the problem report preserves the ZIP permission prompt across a worker restart', async () => {
  const f = fixture();
  let flow = f.create();
  await prepareMediaPermissions(f, flow);
  await flow.start('report', workspace, data);
  await sleep();
  assert.equal((await flow.status(workspace.workspaceId)).status, 'saving');
  f.complete();
  await sleep();
  flow = f.create();
  assert.equal((await flow.status(workspace.workspaceId)).status, 'permission');
  assert.equal(flow.toolbarPermission({ ...tab, id: 8 }), null);
  assert.equal(flow.toolbarPermission({ ...tab, url: tab.url.replace('/1/', '/2/') }), null);
  assert.equal(await flow.restoreToolbarPermission(tab), true);
  assert.equal((await flow.status(workspace.workspaceId)).status, 'ready');
  assert.equal(flow.toolbarPermission(tab), null);
  assert.equal(f.messages.filter(message => message.type === 'OFFSCREEN_EXPORT_START').length, 1);
});

test('the same saved book can request media access after moving to its new bound tab', async () => {
  const f = fixture(), flow = f.create();
  await prepareMediaPermissions(f, flow);
  assert.equal((await flow.status(workspace.workspaceId, 8)).status, 'permission');
  assert.equal(flow.toolbarPermission(tab), null);
  const grant = flow.toolbarPermission({ ...tab, id: 8 });
  assert.ok(grant, 'the current source tab can complete the existing permission request');
  await grant;
  assert.equal((await flow.status(workspace.workspaceId)).status, 'ready');
});

test('a permission prompt can stay open while the report is downloaded and cancelled', async () => {
  const f = fixture(), flow = f.create();
  await prepareMediaPermissions(f, flow);
  let answer;
  f.chrome.permissions.request = () => new Promise(resolve => { answer = resolve; });
  const prompt = flow.toolbarPermission(tab);
  await flow.start('report', workspace, data);
  await sleep();
  answer(false);
  await prompt;
  assert.equal((await flow.status(workspace.workspaceId)).status, 'saving');
  await flow.cancel(workspace.workspaceId);
  assert.equal((await flow.status(workspace.workspaceId)).status, 'permission');
  const retry = flow.toolbarPermission(tab);
  assert.ok(retry);
  answer(true);
  await retry;
  assert.equal((await flow.status(workspace.workspaceId)).status, 'ready');
});

test('browser interrupt reason and unconfirmed offscreen event count survive the handoff', async () => {
  const f = fixture(), flow = f.create();
  await flow.start('zip', workspace, data);
  const { jobId } = f.messages.find(m => m.type === 'OFFSCREEN_EXPORT_START');
  await flow.receive({ type: 'OFFSCREEN_EXPORT_DONE', jobId, status: 'ready', unconfirmedEvents: 12,
    result: { url: f.blob, filename: 'book.zip', revision: 4, loaded: 2, missing: 0 } }, f.sender);
  await sleep();
  f.interrupt('FILE_NO_SPACE');
  await sleep();
  assert.equal(f.events.at(-1)[0].interruptReason, 'FILE_NO_SPACE');
  assert.equal(f.events.at(-1)[0].unconfirmedEvents, 12);
});

test('ZIP attempts retain their collection lineage, acknowledged batches, and terminal status in durable history', async () => {
  const f = fixture(), rows = [];
  const journal = Object.fromEntries(['recover','begin','append','finish'].map(method =>
    [method, async (...args) => rows.push([method, ...structuredClone(args)])]));
  const flow = f.create({ journal, reportEnvironment: () => ({ platform: 'Windows', browserVersion: 'Edg/157' }) });
  await flow.start('zip', workspace, { ...data, collection: { ...data.collection, runId: 'collection-1' } });
  const { jobId } = f.messages.find(m => m.type === 'OFFSCREEN_EXPORT_START');
  assert.deepEqual(rows[0], ['recover', { kind: 'download', activeIds: [] }]);
  assert.equal(rows[1][1].runId, jobId);
  assert.equal(rows[1][1].parentRunId, 'collection-1');
  assert.equal(rows[1][1].platform, 'Windows');
  const events = [{ stage: 'zip', status: 'failed' }];
  const ack = await flow.receive({ type: 'OFFSCREEN_EXPORT_DIAGNOSTIC', jobId, batchSequence: 4, events }, f.sender);
  assert.deepEqual(ack, { ok: true, batchSequence: 4 });
  assert.deepEqual(rows.at(-1), ['append', jobId, events, { batchSequence: 4 }]);
  await flow.receive({ type: 'OFFSCREEN_EXPORT_DONE', jobId, status: 'failed', code: 'zip_write' }, f.sender);
  assert.equal(rows.at(-1)[0], 'finish');
  assert.equal(rows.at(-1)[2].status, 'failed');
});

test('a saved ZIP publishes its complete TXT after a worker restart, and a cancelled retry preserves it', async () => {
  const f = fixture();
  let flow = f.create();
  const text = 'Пропущено 1 из 2 файлов.\r\nphoto.jpg\r\n';
  async function startZip(retained, result) {
    await flow.start('zip', workspace, retained);
    const { jobId } = f.messages.findLast(message => message.type === 'OFFSCREEN_EXPORT_START');
    await flow.receive({ type: 'OFFSCREEN_EXPORT_DONE', status: 'ready', jobId,
      result: { url: f.blob, filename: 'book.zip', revision: retained.exportRevision, ...result } }, f.sender);
    await sleep();
  }
  await startZip(data, { loaded: 1, missing: 1, omissionsText: text });
  f.complete();
  await sleep();
  const retained = { ...data, exportRevision: 5, downloadResult: f.recorded[0] };
  assert.equal((await flow.status(workspace.workspaceId)).detail, 'Пропущено 1 из 2 файлов.');
  flow = f.create();
  await startZip(retained, { loaded: 0, missing: 2, omissionsText: 'different report' });
  await flow.cancel(workspace.workspaceId);
  await flow.start('omissions', workspace, retained);
  await sleep();
  const request = f.messages.findLast(message => message.type === 'OFFSCREEN_REPORT_START');
  assert.equal(request.report, text);
  assert.match(request.filename, /\.txt$/);
  f.complete();
  await sleep();
  await startZip(retained, { loaded: 2, missing: 0 });
  f.complete();
  await sleep();
  assert.equal(f.recorded.at(-1).omissionsSlot, undefined);
});

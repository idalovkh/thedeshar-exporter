import assert from 'node:assert/strict';
import test from 'node:test';
import { installBackground } from '../src/background.js';
import { createExporterContextFixture } from './exporter-context-fixture.js';
import { createWorkspace } from '../src/lib/state.js';

const rootUrl = 'https://progressme.ru/cabinet/school/materials/book/867169/content';
const book = { title: 'Selected textbook', rootUrl };
const owner = id => ({ id: 'extension', url: 'chrome-extension://extension/exporter.html?tab=7', tab: { id, url: 'chrome-extension://extension/exporter.html?tab=7' } });
const source = { id: 'extension', url: rootUrl, frameId: 0, tab: { id: 7, url: rootUrl } };
const event = { kind: 'fetch', url: 'https://progressme.ru/api/lessons/1', data: { lesson: { id: 1, title: 'Authored text' } } };
function setup({ initial = createWorkspace(7) } = {}) {
  let listener, beforeUpdate;
  let state = initial;

  const sessions = {};
  const messages = [];
  const tabs = new Map([[7, { id: 7, url: rootUrl }], [99, owner(99).tab], [100, owner(100).tab]]);
  const sourceReplies = new Map();
  const chrome = {
    runtime: { id: 'extension', getURL: path => `chrome-extension://extension/${path}`,
      sendMessage: async () => {}, onMessage: { addListener: callback => { listener = callback; } } },
    action: { onClicked: { addListener() {} } },
    storage: { session: { get: async key => ({ [key]: sessions[key] }),
      set: async value => Object.assign(sessions, value), remove: async key => { delete sessions[key]; } } },
    tabs: { onRemoved: { addListener() {} }, onUpdated: { addListener() {} }, create: async () => {},
      get: async id => { if (!tabs.has(id)) throw new Error('Closed'); return tabs.get(id); },
      sendMessage: async (id, message) => {
        messages.push(message);
        if (sourceReplies.has(message.type)) return sourceReplies.get(message.type)(message);
        if (message.type === 'CAPTURE_START') return { ok: true, captureId: message.captureId };
        return { ok: true, navigation: { url: tabs.get(id)?.url } };
      },
    },
  };
  const withExporterDocument = createExporterContextFixture(chrome);
  installBackground(chrome, {
    readWorkspace: async () => state,
    updateWorkspace: async (_id, updater) => { if (beforeUpdate) await beforeUpdate(); state = updater(state); return state; },
  });
  const send = (message, sender = owner(99)) => new Promise(resolve => listener({ tabId: 7, ...message }, withExporterDocument(sender), resolve));
  async function begin(sender = owner(99)) {
    const result = await send({ type: 'BEGIN_COLLECTION' }, sender);
    assert.equal(result.ok, true);
    const started = await send({ type: 'START_CAPTURE', collectionId: result.collectionId }, sender);
    assert.equal(started.ok, true);
    return { collectionId: result.collectionId, captureId: started.captureId };
  }
  return { send, begin, sessions, messages, tabs, sourceReplies, setBeforeUpdate: callback => { beforeUpdate = callback; },
    get state() { return state; } };
}

async function fast(promise) {
  // The losing timer is cancelled so a pending source promise cannot delay a run.
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Collection acquisition waited for stale work')), 300); })]); }
  finally { clearTimeout(timer); }
}

test('the retired reset cannot discard a saved archive or interrupt its active capture', async () => {
  const initial = { ...createWorkspace(7), book, snapshots: [{ url: rootUrl, title: 'Old snapshot' }],
    captures: [event], warnings: ['Old warning'], dropped: 3 };
  const app = setup({ initial });
  const run = await app.begin();
  for (const sender of [owner(99), owner(100), source]) {
    const result = await app.send({ type: 'RESET_CAPTURE', book }, sender);
    assert.equal(result.ok, false);
    assert.equal(app.sessions['capture-id:7'], run.captureId);
    assert.equal(app.sessions['collection:7'].collectionId, run.collectionId);
    assert.deepEqual(app.state, initial);
  }
});

test('old run commands and source JSON cannot resurrect data or stop a new run after collection replacement', async () => {
  const app = setup();
  const old = await app.begin();
  assert.equal((await app.send({ type: 'CAPTURE_EVENT', captureId: old.captureId, event }, source)).ok, true);
  assert.equal((await app.send({ type: 'END_COLLECTION', collectionId: old.collectionId })).ok, true);
  for (const type of ['SAVE_COLLECTION', 'START_CAPTURE', 'STOP_CAPTURE', 'END_COLLECTION', 'CLEAR_CAPTURE', 'TAKE_SNAPSHOT']) {
    const result = await app.send({ type, collectionId: old.collectionId, collection: { status: 'cancelled', rootUrl } });
    assert.equal(result.code, 'stale_collection', type);
  }
  const acquired = await app.send({ type: 'BEGIN_COLLECTION' });
  assert.equal(acquired.ok, true);
  assert.equal((await app.send({ type: 'CLEAR_CAPTURE', collectionId: acquired.collectionId })).ok, true);
  const started = await app.send({ type: 'START_CAPTURE', collectionId: acquired.collectionId });
  assert.equal(started.ok, true);
  const current = { collectionId: acquired.collectionId, captureId: started.captureId };
  assert.notEqual(current.collectionId, old.collectionId);
  assert.notEqual(current.captureId, old.captureId);
  for (const type of ['SAVE_COLLECTION', 'START_CAPTURE', 'STOP_CAPTURE', 'END_COLLECTION']) {
    assert.equal((await app.send({ type, collectionId: old.collectionId, collection: { status: 'running', rootUrl } })).code, 'stale_collection', type);
  }
  for (const captureId of [undefined, old.captureId]) {
    assert.equal((await app.send({ type: 'CAPTURE_EVENT', captureId, event }, source)).code, 'stale_capture');
    assert.equal((await app.send({ type: 'CAPTURE_ISSUE', captureId, code: 'response_too_large' }, source)).code, 'stale_capture');
  }
  assert.deepEqual(app.state.captures, []);
  assert.deepEqual(app.state.warnings, []);
  assert.equal(app.state.collection, undefined);
  assert.equal(app.sessions['collection:7'].collectionId, current.collectionId);
  assert.equal(app.sessions['capture-id:7'], current.captureId);
  assert.equal((await app.send({ type: 'CAPTURE_EVENT', captureId: current.captureId, event }, source)).ok, true);
  assert.equal(app.state.captures.length, 1);
});

test('collection replacement runs after an in-flight write and discards that capture', async () => {
  const app = setup();
  const run = await app.begin();
  let release, entered;
  const awaitingUpdate = new Promise(resolve => { entered = resolve; });
  app.setBeforeUpdate(() => { entered(); return new Promise(resolve => { release = resolve; }); });
  const writing = app.send({ type: 'CAPTURE_EVENT', captureId: run.captureId, event }, source);
  await awaitingUpdate;
  const clearing = app.send({ type: 'CLEAR_CAPTURE', collectionId: run.collectionId });
  app.setBeforeUpdate(null);
  release();
  assert.equal((await writing).ok, true);
  assert.equal((await clearing).ok, true);
  assert.deepEqual(app.state.captures, []);
  assert.deepEqual((await app.send({ type: 'GET_STATE' })).state.captures, []);
});

test('an older source script without the capture-ID acknowledgment fails with an update instruction', async () => {
  const app = setup();
  const run = await app.send({ type: 'BEGIN_COLLECTION' });
  app.sourceReplies.set('CAPTURE_START', () => ({ ok: true }));
  const result = await app.send({ type: 'START_CAPTURE', collectionId: run.collectionId });
  assert.equal(result.code, 'source_update_required');
  assert.match(result.error, /Обновите расширение.*перезагрузите/);
  assert.equal(app.sessions['capture:7'], undefined);
  assert.equal(app.sessions['capture-id:7'], undefined);
  assert.equal((await app.send({ type: 'CAPTURE_EVENT', event }, source)).code, 'stale_capture');
});

test('the retired reset cannot delete a retained book after its source switches or closes', async () => {
  const retained = { ...createWorkspace(7), book, captures: [event] };
  const app = setup({ initial: retained });
  app.tabs.set(7, { id: 7, url: rootUrl.replace('867169', '999') });
  assert.equal((await app.send({ type: 'RESET_CAPTURE', book })).ok, false);
  assert.deepEqual(app.state, retained);
  app.tabs.delete(7);
  assert.equal((await app.send({ type: 'RESET_CAPTURE', book })).ok, false);
  assert.deepEqual(app.state, retained);
});

test('ending an aborted run cancels only a still-running report and preserves terminal reports', async () => {
  for (const status of ['running', 'finished', 'failed', 'cancelled']) {
    const app = setup();
    const run = await app.begin();
    await app.send({ type: 'SAVE_COLLECTION', collectionId: run.collectionId, collection: { status, rootUrl } });
    assert.equal((await app.send({ type: 'END_COLLECTION', collectionId: run.collectionId })).ok, true);
    assert.equal(app.state.collection.status, status === 'running' ? 'cancelled' : status);
  }
});

test('a frozen old source cannot block a new collection after its dashboard chooses another book', async () => {
  const app = setup();
  const old = await app.begin();
  app.sourceReplies.set('CAPTURE_STOP', () => new Promise(() => {}));
  const nextOwner = { id: 'extension', url: 'chrome-extension://extension/exporter.html?tab=8',
    tab: { id: 99, url: 'chrome-extension://extension/exporter.html?tab=8' } };
  app.tabs.set(99, nextOwner.tab);
  app.tabs.set(8, { id: 8, url: rootUrl.replace('867169', '999') });
  const next = await fast(app.send({ type: 'BEGIN_COLLECTION', tabId: 8 }, nextOwner));
  assert.equal(next.ok, true);
  assert.notEqual(next.collectionId, old.collectionId);
  assert.equal(app.sessions['capture:7'], undefined);
  assert.equal(app.sessions['collection:7'], undefined);
  assert.equal(app.sessions['collection-owner:99'], 8);
  assert.equal(app.sessions['collection:8'].collectionId, next.collectionId);
});

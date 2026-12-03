import assert from 'node:assert/strict';
import test from 'node:test';
import { installBackground } from '../src/background.js';
import { createExporterContextFixture, seedDashboardWorkspace } from './exporter-context-fixture.js';
import { createWorkspace } from '../src/lib/state.js';

const rootUrl = 'https://progressme.ru/cabinet/school/materials/book/71/content';
const dashboardUrl = (id, tabId = 7) => `chrome-extension://extension/exporter.html?workspace=${id}&tab=${tabId}`;
function fixture() {
  const sessions = {}, records = new Map(), replies = new Map();
  const tabs = new Map([[7, { id: 7, url: rootUrl }], [8, { id: 8, url: rootUrl }],
    [99, { id: 99, url: 'chrome-extension://extension/exporter.html?tab=7' }],
    [100, { id: 100, url: 'chrome-extension://extension/exporter.html?tab=8' }]]);
  let listener;
  const chrome = {
    runtime: { id: 'extension', getURL: path => `chrome-extension://extension/${path}`, sendMessage: async () => {},
      onMessage: { addListener: callback => { listener = callback; } } },
    action: { onClicked: { addListener() {} } },
    storage: { session: { get: async key => ({ [key]: sessions[key] }),
      set: async values => Object.assign(sessions, structuredClone(values)), remove: async key => { delete sessions[key]; } } },
    tabs: { onRemoved: { addListener() {} }, onUpdated: { addListener() {} }, create: async () => {},
      get: async id => { if (!tabs.has(id)) throw new Error('Closed'); return tabs.get(id); },
      sendMessage: async (_id, message) => replies.has(message.type) ? replies.get(message.type)(message) : { ok: true, captureId: message.captureId },
    },
  };
  const withExporterDocument = createExporterContextFixture(chrome);
  installBackground(chrome, {
    readWorkspace: async id => records.get(id) || createWorkspace(id),
    updateWorkspace: async (id, update) => { const result = update(records.get(id) || createWorkspace(id)); records.set(id, result); return result; },
  });
  const send = (message, senderId = 99) => new Promise(resolve => {
    const tab = tabs.get(senderId);
    listener({ tabId: 7, ...message }, withExporterDocument({ id: 'extension', url: tab.url, frameId: 0, tab }), resolve);
  });
  return { send, sessions, records, replies, tabs, async resolve(tabId = 7, senderId = 99) {
    const result = await seedDashboardWorkspace(chrome, tabId);
    tabs.get(senderId).url = dashboardUrl(result.workspaceId, tabId);
    return result.workspaceId;
  } };
}
test('the retired dashboard command cannot stop an active collection', async () => {
  const app = fixture(), workspaceId = await app.resolve();
  const run = await app.send({ type: 'BEGIN_COLLECTION', workspaceId });
  assert.equal(run.ok, true);
  const stopped = await app.send({ type: 'CANCEL_COLLECTION', workspaceId, collectionId: run.collectionId });
  assert.equal(stopped.ok, false);
  assert.equal(stopped.error, 'Неизвестная команда.');
  assert.equal(app.sessions['collection:7'].collectionId, run.collectionId);
});

test('a rebound book cannot collect into one workspace from two source tabs', async () => {
  const app = fixture(), workspaceId = await app.resolve();
  assert.equal(await app.resolve(8, 100), workspaceId);
  const oldTab = await app.send({ type: 'BEGIN_COLLECTION', workspaceId, requestId: 'old-binding' });
  assert.equal(oldTab.ok, false);
  const current = await app.send({ type: 'BEGIN_COLLECTION', tabId: 8, workspaceId, requestId: 'new-binding' }, 100);
  assert.equal(current.ok, true, current.error);
  assert.equal((await app.send({ type: 'BEGIN_COLLECTION', tabId: 8, workspaceId, requestId: 'competing' })).ok, false);
  assert.equal(app.sessions['collection:8'].collectionId, current.collectionId);
  assert.equal(app.sessions['collection:7'], undefined);
});

test('a source switched to another book still permits scoped failure checkpoint and cleanup', async () => {
  const app = fixture(), workspaceId = await app.resolve();
  const run = await app.send({ type: 'BEGIN_COLLECTION', workspaceId, requestId: 'first-request' });
  assert.equal(run.ok, true, run.error);
  app.tabs.get(7).url = rootUrl.replace('/71/', '/81/');
  const saved = await app.send({ type: 'SAVE_COLLECTION', workspaceId, collectionId: run.collectionId,
    collection: { title: 'Original book', rootUrl, status: 'failed', items: [] } });
  assert.equal(saved.ok, true, saved.error);
  assert.equal((await app.send({ type: 'STOP_CAPTURE', workspaceId, collectionId: run.collectionId })).ok, true);
  assert.equal((await app.send({ type: 'END_COLLECTION', workspaceId, collectionId: run.collectionId })).ok, true);
  assert.equal(app.records.get(workspaceId).collection.status, 'failed');
  assert.equal(app.sessions['collection:7'], undefined);
});

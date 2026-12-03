import assert from 'node:assert/strict';
import test from 'node:test';
import { installBackground } from '../src/background.js';
import { createCollectionTransition } from '../src/lib/collection-transition.js';
import { SOURCE_STALL_MS } from '../src/lib/source-transition-policy.js';
import { createExporterContextFixture } from './exporter-context-fixture.js';
import { createWorkspace } from '../src/lib/state.js';

const book = 'https://progressme.ru/cabinet/school/materials/book/71/content';
const section = 'https://progressme.ru/lesson-editor/book/71/lesson/8/section/9';
const documentToken = 'source-document-00000001';
function fixture() {
  const sessions = {}, events = {}, actions = [];
  let listener, onGrant, tab = { id: 7, url: book, status: 'complete' }, frame = { url: book, documentId: 'first-document', errorOccurred: false };
  let state = createWorkspace(7), connected = true, disconnectMessage = 'Could not establish connection. Receiving end does not exist.';
  const owner = { id: 'extension', url: 'chrome-extension://extension/exporter.html?tab=7',
    tab: { id: 99, url: 'chrome-extension://extension/exporter.html?tab=7' } };
  const event = name => ({ addListener: callback => { events[name] = callback; } });
  const chrome = {
    runtime: { id: 'extension', getURL: path => `chrome-extension://extension/${path}`,
      onMessage: { addListener: callback => { listener = callback; } }, sendMessage: async () => {} },
    action: { onClicked: { addListener() {} } },
    storage: { session: { get: async key => ({ [key]: structuredClone(sessions[key]) }),
      set: async values => {
        Object.assign(sessions, structuredClone(values));
        if (values['source-navigation:7']) onGrant?.();
      }, remove: async key => { delete sessions[key]; } } },
    tabs: { onRemoved: event('removed'), onUpdated: event('updated'),
      get: async id => id === 7 ? structuredClone(tab) : { id, url: owner.url },
      update: async (id, patch) => { actions.push({ type: 'native', id, ...patch }); },
      sendMessage: async (_id, message) => {
        actions.push(message);
        if (!connected) throw new Error(disconnectMessage);
        if (message.type === 'CAPTURE_START') return { ok: true, captureId: message.captureId };
        if (message.type === 'MATERIAL_NAVIGATION') return { ok: true, navigation: { url: book, kind: 'book', materialId: '71', documentToken,
          items: [{ key: 'lesson-8', kind: 'lesson', sourceId: '8' }] } };
        return { ok: true };
      } },
    webNavigation: { onBeforeNavigate: event('before'), onCommitted: event('committed'), onErrorOccurred: event('error'),
      onHistoryStateUpdated: event('history'), onReferenceFragmentUpdated: event('fragment'), onTabReplaced: event('replaced'),
      getFrame: async () => structuredClone(frame) },
  };
  const withExporterDocument = createExporterContextFixture(chrome);
  installBackground(chrome, { readWorkspace: async () => state, updateWorkspace: async (_id, update) => { state = update(state); return state; } });
  const send = (message, sender = owner) => new Promise(resolve => listener({ tabId: 7, collectionId: sessions['collection:7']?.collectionId, ...message }, withExporterDocument(sender), resolve));
  return { send, sessions, actions, owner,
    emit: (name, details) => events[name]({ tabId: 7, frameId: 0, timeStamp: Date.now(), ...details }),
    onGrant: callback => { onGrant = callback; },
    disconnect: (message = disconnectMessage) => { connected = false; disconnectMessage = message; },
    setError: () => { tab = { id: 7, status: 'complete' }; frame = { url: section, documentId: 'failed-document', errorOccurred: true }; },
    setPending: value => { tab.pendingUrl = value; tab.status = 'loading'; },
    setFrame: value => { frame = value; }, setTab: value => { tab = value; } };
}

test('browser navigation failure remains retryable while the source content receiver is gone', async () => {
  const app = fixture();
  await app.send({ type: 'BEGIN_COLLECTION' }); await app.send({ type: 'START_CAPTURE' });
  await app.send({ type: 'GET_NAVIGATION' });
  const started = await app.send({ type: 'OPEN_MATERIAL_ITEM', key: 'lesson-8', expectedUrl: book, expectedDocumentToken: documentToken });
  assert.ok(started.transition?.id);
  app.emit('before', { url: section }); app.setError(); app.disconnect();
  app.emit('error', { url: section, documentId: 'failed-document', error: 'net::ERR_TUNNEL_CONNECTION_FAILED' });
  const status = await app.send({ type: 'GET_SOURCE_STATUS', transitionId: started.transition.id });
  assert.equal(status.sourceStatus?.state, 'network_error');
  assert.equal(status.sourceStatus.canRetry, true);
  const retry = await app.send({ type: 'RETRY_SOURCE_NAVIGATION', transitionId: started.transition.id });
  assert.equal(retry.ok, true, retry.error); assert.equal(retry.transition.attempt, 2);
  assert.deepEqual(app.actions.at(-1), { type: 'native', id: 7, url: section });
});

test('a stalled section reloads once after the background skips the definition request retry', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const app = fixture();
  await app.send({ type: 'BEGIN_COLLECTION' }); await app.send({ type: 'START_CAPTURE' });
  await app.send({ type: 'GET_NAVIGATION' });
  const started = await app.send({ type: 'OPEN_MATERIAL_ITEM', key: 'lesson-8', expectedUrl: book, expectedDocumentToken: documentToken });
  assert.ok(started.transition?.id);

  app.setTab({ id: 7, url: section, status: 'complete' });
  app.setFrame({ url: section, documentId: 'first-document', errorOccurred: false });
  app.emit('history', { url: section, documentId: 'first-document' });
  const commands = [];
  const transition = createCollectionTransition({
    now: Date.now,
    async request(type, payload) {
      const response = await app.send({ type, ...payload });
      assert.equal(response.ok, true, response.error);
      if (type !== 'GET_SOURCE_STATUS') commands.push({ type, payload, response });
      return response;
    },
  });
  transition.accept(started.transition);
  const status = await transition.status();
  assert.equal(status.url, section);
  assert.equal(status.navigation.cause, 'expected_spa');

  now += SOURCE_STALL_MS + 1;
  assert.equal(transition.attemptRemaining(), 0);
  const recovery = await transition.recover('section_loading_timeout');
  assert.deepEqual(commands.map(command => command.type), ['RETRY_DEFINITION_REQUEST', 'RETRY_SOURCE_NAVIGATION']);
  assert.deepEqual(commands[0].response, { ok: true, retried: false, reason: 'protocol_unverified' });
  assert.equal(commands[1].payload.stalled, true);
  assert.equal(recovery.definitionRetrySkipped, true);
  assert.deepEqual(recovery.transition, { ...started.transition, attempt: 2 });
  assert.deepEqual(app.actions.filter(action => action.type === 'native'), [{ type: 'native', id: 7, url: section }]);
});

test('a definition request retry rejects missing or foreign transition IDs', async () => {
  const app = fixture();
  await app.send({ type: 'BEGIN_COLLECTION' }); await app.send({ type: 'START_CAPTURE' });
  await app.send({ type: 'GET_NAVIGATION' });
  const started = await app.send({ type: 'OPEN_MATERIAL_ITEM', key: 'lesson-8', expectedUrl: book, expectedDocumentToken: documentToken });
  assert.ok(started.transition?.id);
  const before = structuredClone(app.sessions['source-navigation:7']);
  const actionCount = app.actions.length;
  for (const transitionId of [undefined, '', 'different-transition']) {
    const response = await app.send({ type: 'RETRY_DEFINITION_REQUEST', transitionId });
    assert.equal(response.ok, false);
    assert.equal(response.code, 'stale_collection');
  }
  assert.deepEqual(app.sessions['source-navigation:7'], before);
  assert.equal(app.actions.length, actionCount);
});

test('loading the selected book stays loading instead of reporting another book', async () => {
  const app = fixture();
  app.setPending(section);
  const result = await app.send({ type: 'GET_SOURCE_STATUS' });
  assert.equal(result.sourceStatus?.state, 'loading');
});

test('a different exporter owner or forged collection cannot inspect or retry a transition', async () => {
  const app = fixture();
  await app.send({ type: 'BEGIN_COLLECTION' }); await app.send({ type: 'START_CAPTURE' });
  const started = await app.send({ type: 'OPEN_MATERIAL_ITEM', key: 'lesson-8', expectedUrl: book, expectedDocumentToken: documentToken });
  for (const type of ['GET_SOURCE_STATUS', 'RETRY_SOURCE_NAVIGATION', 'RETRY_DEFINITION_REQUEST']) {
    const forged = await app.send({ type, transitionId: started.transition?.id, collectionId: 'other-collection' });
    assert.equal(forged.ok, false, type);
    const alien = await app.send({ type, transitionId: started.transition?.id }, { ...app.owner, tab: { id: 100, url: app.owner.url } });
    assert.equal(alien.ok, false, type);
    const source = await app.send({ type, transitionId: started.transition?.id }, { id: 'extension', frameId: 0, url: book, tab: { id: 7, url: book } });
    assert.equal(source.ok, false, type);
  }
});


test('initial same-URL history reaches the real background without poisoning its reload transition', async () => {
  const app = fixture();
  await app.send({ type: 'BEGIN_COLLECTION' }); await app.send({ type: 'START_CAPTURE' });
  await app.send({ type: 'GET_NAVIGATION' });
  const started = await app.send({ type: 'NAVIGATE_SOURCE', url: book, expectedUrl: book, expectedDocumentToken: documentToken });
  assert.equal(started.ok, true, started.error);
  const before = structuredClone(app.sessions['source-navigation:7']);
  app.emit('history', { url: book, documentId: 'first-document' });
  const waiting = await app.send({ type: 'GET_SOURCE_STATUS', transitionId: started.transition.id });
  assert.equal(waiting.sourceStatus.state, 'same_book');
  assert.deepEqual(app.sessions['source-navigation:7'], before);
  app.emit('before', { url: book });
  const targetDocument = '22222222-2222-4222-8222-222222222222';
  app.emit('committed', { url: book, documentId: targetDocument });
  app.setFrame({ url: book, documentId: targetDocument, errorOccurred: false });
  const status = await app.send({ type: 'GET_SOURCE_STATUS', transitionId: started.transition.id });
  assert.equal(status.sourceStatus.state, 'same_book');
  assert.equal(status.sourceStatus.navigation.cause, 'expected_commit');
});

test('terminal background navigation and retry replies preserve the exact safe stop context', async () => {
  const app = fixture();
  await app.send({ type: 'BEGIN_COLLECTION' }); await app.send({ type: 'START_CAPTURE' });
  await app.send({ type: 'GET_NAVIGATION' });
  const started = await app.send({ type: 'NAVIGATE_SOURCE', url: book, expectedUrl: book, expectedDocumentToken: documentToken });
  app.emit('before', { url: book });
  const targetDocument = '22222222-2222-4222-8222-222222222222';
  app.emit('committed', { url: book, documentId: targetDocument });
  app.setFrame({ url: book, documentId: targetDocument, errorOccurred: false });
  await app.send({ type: 'GET_SOURCE_STATUS', transitionId: started.transition.id });
  app.emit('before', { url: `${book}?token=private-secret#private`, documentId: undefined });
  for (const type of ['GET_NAVIGATION', 'RETRY_SOURCE_NAVIGATION']) {
    const result = await app.send({ type, transitionId: started.transition.id });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'source_left_page');
    assert.match(result.error, /повторно перезагружена/);
    assert.equal(result.navigation.cause, 'navigation_after_commit');
    assert.equal(result.navigation.event, 'onBeforeNavigate');
    assert.equal(result.navigation.documentId, undefined, 'onBeforeNavigate has no document ID');
    assert.equal(result.navigation.currentDocumentId, targetDocument);
    assert.equal(result.navigation.observedUrl, book);
    assert.equal(result.navigation.events.at(-1).cause, 'navigation_after_commit');
    assert.doesNotMatch(JSON.stringify(result), /private-secret|#private|token=/);
  }
  assert.equal(app.actions.filter(action => action.type === 'NAVIGATE_SOURCE').length, 1);
});


test('a Chrome BFCache message-channel closure is a source disconnect rather than an unknown operation failure', async () => {
  const app = fixture();
  app.disconnect('The page keeping the extension port is moved into back/forward cache, so the message channel is closed.');
  const result = await app.send({ type: 'GET_NAVIGATION' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'source_disconnected');
  assert.doesNotMatch(result.error, /back.forward cache|extension port|message channel/i);
});

for (const [label, reason, dispatched] of [
  ['missing receiver', 'Could not establish connection. Receiving end does not exist.', false],
  ['lost reply', 'The message port closed before a response was received.', true],
]) {
  test(`navigation grants distinguish ${label} when a lesson command disconnects`, async () => {
    const app = fixture(), commandId = crypto.randomUUID();
    await app.send({ type: 'BEGIN_COLLECTION' }); await app.send({ type: 'START_CAPTURE' });
    await app.send({ type: 'GET_NAVIGATION' });
    app.disconnect(reason);
    const result = await app.send({ type: 'OPEN_MATERIAL_ITEM', key: 'lesson-8',
      expectedUrl: book, expectedDocumentToken: documentToken, commandId });
    assert.equal(result.code, 'source_disconnected');
    const matching = await app.send({ type: 'GET_SOURCE_STATUS', commandId });
    assert.equal(matching.sourceStatus.commandId, dispatched ? commandId : undefined);
    const unrelated = await app.send({ type: 'GET_SOURCE_STATUS', commandId: crypto.randomUUID() });
    assert.equal(unrelated.sourceStatus.transitionId, undefined);
  });
}

test('a provisional grant cleared by the final browser guard can be retried exactly once', async () => {
  const app = fixture(), commandId = crypto.randomUUID();
  await app.send({ type: 'BEGIN_COLLECTION' }); await app.send({ type: 'START_CAPTURE' });
  await app.send({ type: 'GET_NAVIGATION' });
  app.onGrant(() => app.setPending(book));
  const command = { type: 'OPEN_MATERIAL_ITEM', key: 'lesson-8', expectedUrl: book, expectedDocumentToken: documentToken, commandId };
  assert.equal((await app.send(command)).code, 'source_loading');
  assert.equal(app.actions.filter(action => action.type === command.type).length, 0);
  assert.equal((await app.send({ type: 'GET_SOURCE_STATUS', commandId })).sourceStatus.transitionId, undefined);
  app.onGrant(undefined);
  app.setTab({ id: 7, url: book, status: 'complete' });
  assert.equal((await app.send(command)).ok, true);
  assert.equal((await app.send(command)).ok, true);
  assert.equal(app.actions.filter(action => action.type === command.type).length, 1);
});

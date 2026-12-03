import assert from 'node:assert/strict';
import test from 'node:test';
import { bindingBackground, dashboardUrl, tick } from './exporter-binding-background-fixture.js';

test('hidden extension tab URLs do not prevent scoped reads, collection or reopening', async () => {
  const app = bindingBackground(), workspaceId = await app.resolve();
  const state = await app.send({ type: 'GET_STATE', workspaceId });
  assert.equal(state.ok, true, state.error);
  const run = await app.send({ type: 'BEGIN_COLLECTION', workspaceId, requestId: 'first-run' });
  assert.equal(run.ok, true, run.error);
  assert.equal((await app.send({ type: 'START_CAPTURE', workspaceId, collectionId: run.collectionId })).ok, true);
  const report = await app.send({ type: 'GET_PROBLEM_REPORT', workspaceId });
  assert.equal(report.ok, false);
  assert.equal(report.report, undefined);
  app.restart();
  assert.equal((await app.send({ type: 'GET_STATE', workspaceId })).ok, true, 'Live owner survives a service-worker restart');
  assert.equal((await app.send({ type: 'END_COLLECTION', workspaceId, collectionId: run.collectionId })).ok, true);
  app.chrome.webNavigation = { getFrame: async ({ tabId }) => app.tabs.get(tabId) };
  const send = app.chrome.tabs.sendMessage;
  app.chrome.tabs.sendMessage = async (id, message) => {
    const result = await send(id, message);
    return message.type === 'INLINE_EXPORT_TOGGLE' ? { ...result, visible: true } : result;
  };
  const tabCount = app.tabs.size;
  await app.click(7);
  await app.click(7);
  assert.equal(app.tabs.size, tabCount);
  assert.equal(app.calls.filter(call => call.id === 7 && call.type === 'INLINE_EXPORT_TOGGLE').length, 2);
});

test('another workspace is refused with a specific safe binding diagnostic', async () => {
  const app = bindingBackground();
  await app.resolve();
  const other = await app.resolve(8, 100);
  const result = await app.send({ type: 'GET_STATE', workspaceId: other });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'exporter_binding_mismatch');
  assert.deepEqual(result.binding, { cause: 'workspace_mismatch', operation: 'GET_STATE' });
  assert.equal(result.state, undefined);
});

for (const [cause, lookup] of [
  ['context_missing', () => []],
  ['context_ambiguous', (_filter, contexts) => [...contexts, { ...contexts[0], documentId: 'another-document' }]],
  ['context_lookup_failed', () => { throw new Error('private-api-error'); }],
]) {
  test(`${cause} does not authorize a scoped command`, async () => {
    const app = bindingBackground(), workspaceId = await app.resolve();
    app.setLookup(lookup);
    const result = await app.send({ type: 'GET_STATE', workspaceId });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'exporter_binding_mismatch');
    assert.deepEqual(result.binding, { cause, operation: 'GET_STATE' });
    assert.doesNotMatch(JSON.stringify(result), /private-api-error|owner-document|chrome-extension:/);
  });
}

test('a document replaced at the same exporter URL cannot use old queued messages or its lease', async () => {
  const app = bindingBackground(), workspaceId = await app.resolve();
  const old = app.sender(99);
  const run = await app.send({ type: 'BEGIN_COLLECTION', workspaceId, requestId: 'old-run' });
  assert.equal(run.ok, true, run.error);
  app.navigate(99, dashboardUrl(workspaceId), 'replacement-document');
  const result = await app.send({ type: 'GET_STATE', workspaceId }, 99, old);
  assert.equal(result.ok, false);
  assert.equal(result.binding?.cause, 'document_mismatch');
  for (let i = 0; i < 8; i++) await tick();
  assert.equal(app.sessions['collection:7'], undefined);
});

test('scoped source reads cannot point at another tab', async () => {
  const app = bindingBackground(), workspaceId = await app.resolve();
  const refused = await app.send({ type: 'GET_STATE', tabId: 8, workspaceId });
  assert.equal(refused.ok, false);
  assert.deepEqual(refused.binding, { cause: 'source_tab_mismatch', operation: 'GET_STATE' });
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { bindingBackground, bookUrl, deferred, tick } from './exporter-binding-background-fixture.js';
import { savedResumeState } from './resume-ui-fixture.js';

const sourceDocument = 'inline-source-document-1';

function inlineBackground() {
  const app = bindingBackground();
  app.tabs.get(7).documentId = sourceDocument;
  app.chrome.webNavigation = {
    async getFrame({ tabId }) {
      const tab = app.tabs.get(tabId);
      return tab && { url: tab.url, documentId: tab.documentId, documentLifecycle: 'active' };
    },
  };
  const send = app.chrome.tabs.sendMessage;
  app.chrome.tabs.sendMessage = (id, message) => message.type === 'INLINE_EXPORT_TOGGLE'
    ? Promise.resolve({ ok: true, visible: true })
    : send(id, message);
  const command = (type, fields = {}, sender = {}) => app.send({ type, ...fields }, 7, sender);
  return { ...app, command };
}

test('toolbar opens an inline view without creating a tab and reload restores it', async () => {
  const app = inlineBackground();
  const tabs = app.tabs.size;
  assert.equal((await app.command('INLINE_EXPORT_READY')).visible, false);
  await app.click(7);
  assert.equal(app.tabs.size, tabs);
  const opened = await app.command('INLINE_EXPORT_READY');
  assert.equal(opened.visible, true);
  assert.equal(opened.state.canStart, true);
  assert.equal(opened.state.status, 'ready');
  const next = 'inline-source-document-2';
  app.navigate(7, bookUrl(71), next);
  const { workspaceId } = opened.state;
  assert.equal((await app.command('INLINE_EXPORT_READY')).state.workspaceId, workspaceId);
  assert.equal((await app.command('INLINE_EXPORT_STATUS', {}, { documentId: sourceDocument })).ok, false);
  assert.equal((await app.command('INLINE_EXPORT_START', { workspaceId, mode: 'new' }, { frameId: 2 })).ok, false);
  assert.equal((await app.command('INLINE_EXPORT_OPEN', { workspaceId, purpose: 'dashboard' }, { documentId: sourceDocument })).ok, false);
  assert.equal(app.tabs.size, tabs);
  app.navigate(7, bookUrl(81), 'inline-source-document-3');
  assert.equal((await app.command('INLINE_EXPORT_READY')).visible, false);
});

test('inline start is scoped to the validated workspace and excludes a simultaneous dashboard start', async () => {
  const app = inlineBackground();
  await app.click(7);
  const { state: { workspaceId } } = await app.command('INLINE_EXPORT_READY');
  assert.equal((await app.command('INLINE_EXPORT_START', { workspaceId: 'forged-workspace', mode: 'new' })).ok, false);
  const send = app.chrome.tabs.sendMessage;
  const preflight = deferred();
  const unblock = deferred();
  let waiting = true;
  app.chrome.tabs.sendMessage = async (id, message) => {
    if (message.type === 'MATERIAL_NAVIGATION') {
      if (!waiting) {
        const response = await send(id, message);
        return { ...response, navigation: { ...response.navigation, blocked: true } };
      }
      waiting = false;
      preflight.resolve();
      await unblock.promise;
    }
    return send(id, message);
  };
  const tabs = app.tabs.size;
  const started = app.command('INLINE_EXPORT_START', { workspaceId, mode: 'new' });
  await preflight.promise;
  app.tabs.get(99).url = `chrome-extension://extension/exporter.html?workspace=${workspaceId}&tab=7`;
  const refused = app.send({ type: 'BEGIN_COLLECTION', workspaceId, mode: 'new' }, 99);
  await tick();
  unblock.resolve();
  const result = await started;
  assert.equal(result.ok, true, result.error);
  const overlap = await refused;
  assert.equal(overlap.code, 'collection_locked');
  await tick();
  assert.equal(app.tabs.size, tabs);
});

test('an orphaned inline lease pauses the saved checkpoint after a worker restart', async () => {
  const app = inlineBackground();
  app.records.set(7, savedResumeState());
  await app.click(7);
  const { state: { workspaceId } } = await app.command('INLINE_EXPORT_READY');
  const retained = app.records.get(7);
  retained.collection.status = 'running';
  app.sessions['collection:7'] = {
    ownerTabId: 7, inlineRunId: 'lost-worker', collectionId: 'old-collection', workspaceId, storageId: 7,
    bookKey: 'https://progressme.ru/book/71',
  };
  app.sessions['collection-owner:7'] = 7;
  app.restart();
  const resumed = await app.command('INLINE_EXPORT_READY');
  assert.equal(resumed.state.status, 'paused');
  assert.equal(resumed.state.canResume, true);
  assert.equal(app.sessions['collection:7'], undefined);
  assert.deepEqual(app.records.get(7).snapshots, retained.snapshots);
});

test('another book previously bound to the collecting tab can open in its own tab', async () => {
  const app = inlineBackground();
  app.navigate(7, bookUrl(81), 'other-book-old-document');
  await app.click(7);
  const other = await app.command('INLINE_EXPORT_READY');
  app.navigate(7, bookUrl(71), sourceDocument);
  await app.click(7);
  const { state: { workspaceId } } = await app.command('INLINE_EXPORT_READY');
  app.tabs.get(8).documentId = 'other-book-current-document';

  const send = app.chrome.tabs.sendMessage;
  const unblock = deferred();
  let inspections = 0;
  app.chrome.tabs.sendMessage = async (id, message) => {
    const response = await send(id, message);
    if (id !== 7 || message.type !== 'MATERIAL_NAVIGATION' || ++inspections === 1) return response;
    await unblock.promise;
    return { ...response, navigation: { ...response.navigation, blocked: true } };
  };
  try {
    assert.equal((await app.command('INLINE_EXPORT_START', { workspaceId, mode: 'new' })).ok, true);
    const tabs = app.tabs.size;
    await app.click(8);
    const opened = await app.send({ type: 'INLINE_EXPORT_READY' }, 8);
    assert.equal(opened.visible, true);
    assert.equal(opened.state.workspaceId, other.state.workspaceId);
    assert.equal(app.tabs.size, tabs);
  } finally {
    unblock.resolve();
  }
});

test('a toolbar click cannot open a standalone exporter even when the source receiver is missing', async () => {
  const app = inlineBackground();
  const count = app.tabs.size;
  const badges = [];
  app.chrome.action.setBadgeText = async value => badges.push(value);
  app.chrome.tabs.sendMessage = async () => { throw Error('Receiving end does not exist'); };
  await app.click(7);
  assert.equal(app.tabs.size, count);
  assert.ok(badges.some(badge => badge.tabId === 7 && badge.text === '!'));
});

test('the selected book rejects an explicit request for the removed exporter page', async () => {
  const app = inlineBackground();
  await app.click(7);
  const { state: { workspaceId } } = await app.command('INLINE_EXPORT_READY');
  const count = app.tabs.size;
  assert.equal((await app.command('INLINE_EXPORT_OPEN', { workspaceId, purpose: 'dashboard' })).ok, false);
  assert.equal(app.tabs.size, count);
});

test('only the diagnostics extension page can list or read a running attempt during a stalled command', async () => {
  const app = inlineBackground();
  await app.click(7);
  const { state: { workspaceId } } = await app.command('INLINE_EXPORT_READY');
  const read = app.chrome.tabs.sendMessage;
  const instructions = deferred(), release = deferred();
  let blockNext = false;
  app.chrome.tabs.sendMessage = async (id, message) => {
    if (message.type === 'MATERIAL_NAVIGATION') {
      if (blockNext) {
        instructions.resolve();
        await release.promise;
        const response = await read(id, message);
        return { ...response, navigation: { ...response.navigation, blocked: true, blockedReasonCode: 'pagination' } };
      }
      blockNext = true;
    }
    return read(id, message);
  };
  try {
    assert.equal((await app.command('INLINE_EXPORT_START', { workspaceId, mode: 'new' })).ok, true);
    await instructions.promise;
    for (const sender of [{}, { url: app.chrome.runtime.getURL('src/ui/diagnostics.html'), id: 'foreign' },
      { url: app.chrome.runtime.getURL('src/ui/diagnostics.html'), frameId: 2 }]) {
      assert.equal((await app.command('DIAGNOSTIC_RUN_LIST', {}, sender)).ok, false);
    }
    const options = { url: app.chrome.runtime.getURL('src/ui/diagnostics.html') };
    const { runs } = await app.command('DIAGNOSTIC_RUN_LIST', {}, options);
    assert.equal(runs[0].workspaceId, workspaceId);
    const { report } = await app.command('DIAGNOSTIC_RUN_REPORT', { runId: runs[0].runId }, options);
    assert.equal(report.status, 'running');
    assert.equal(report.events[0].stage, 'book');
    assert.equal(report.events.at(-1).command, 'GET_NAVIGATION');
    assert.equal(report.events.at(-1).commandPhase, 'sent');
    assert.equal((await app.command('INLINE_EXPORT_OPEN', { purpose: 'diagnostics', workspaceId })).ok, true);
    assert.ok([...app.tabs.values()].some(tab => tab.url.endsWith('#' + report.runId)));
  } finally { release.resolve(); }
});

for (const blocked of ['MATERIAL_NAVIGATION', 'NAVIGATE_SOURCE']) test(
  `inline stop interrupts a silent ${blocked} without waiting for the reply`, { timeout: 2000 }, async () => {
  const app = inlineBackground();
  const retained = savedResumeState();
  app.records.set(7, retained);
  await app.click(7);
  const { state: { workspaceId } } = await app.command('INLINE_EXPORT_READY');
  const send = app.chrome.tabs.sendMessage;
  const waiting = deferred(), lateReply = deferred();
  let reads = 0;
  app.chrome.tabs.sendMessage = async (id, message) => {
    if (message.type === blocked && ++reads === (blocked === 'MATERIAL_NAVIGATION' ? 2 : 1)) {
      waiting.resolve();
      await lateReply.promise;
    }
    return send(id, message);
  };

  let timeout;
  try {
    const started = await app.command('INLINE_EXPORT_START', { workspaceId, mode: 'resume' });
    assert.equal(started.ok, true);
    const { runId } = started.state;
    await waiting.promise;
    if (blocked === 'NAVIGATE_SOURCE') assert.equal(app.sessions['capture:7'], true);
    const refused = await app.command('INLINE_EXPORT_STOP', { workspaceId, runId }, { documentId: 'stale-document' });
    assert.equal(refused.ok, false);
    const stopped = await Promise.race([
      app.command('INLINE_EXPORT_STOP', { workspaceId, runId }),
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Stop waited for the silent source')), 300); }),
    ]);
    assert.equal(stopped.ok, true, stopped.error);
    const diagnostics = { url: app.chrome.runtime.getURL('src/ui/diagnostics.html') };
    let run;
    for (let i = 0; i < 30; i++) {
      run = (await app.command('DIAGNOSTIC_RUN_LIST', {}, diagnostics)).runs[0];
      if (run.status === 'cancelled' && !app.sessions['collection:7']) break;
      await tick();
    }
    assert.equal(run.status, 'cancelled');
    assert.deepEqual(app.records.get(7).snapshots, retained.snapshots);
    assert.equal(app.sessions['collection:7'], undefined);
    assert.equal(app.sessions['capture-id:7'], undefined);
  } finally {
    clearTimeout(timeout);
    lateReply.resolve();
  }
  await tick();
  assert.equal(app.sessions['collection:7'], undefined);
  assert.deepEqual(app.records.get(7).snapshots, retained.snapshots);
});

test('stopping during lease persistence preserves the saved book and a late stop cannot cancel the next run', { timeout: 2000 }, async () => {
  const app = inlineBackground();
  const retained = savedResumeState();
  app.records.set(7, retained);
  await app.click(7);
  const { state: { workspaceId } } = await app.command('INLINE_EXPORT_READY');
  const entered = deferred(), release = deferred();
  const set = app.chrome.storage.session.set;
  let held = false;
  app.chrome.storage.session.set = async value => {
    if (value['collection:7'] && !held) {
      held = true;
      entered.resolve();
      await release.promise;
    }
    await set(value);
  };
  const start = () => app.command('INLINE_EXPORT_START', { workspaceId, mode: 'resume' });
  const stop = runId => app.command('INLINE_EXPORT_STOP', { workspaceId, runId });
  const first = await start();
  assert.equal(first.ok, true, first.error);
  try {
    await entered.promise;
    assert.equal((await stop(first.state.runId)).ok, true);
  } finally { release.resolve(); }
  for (let i = 0; i < 20 && (await app.command('INLINE_EXPORT_STATUS')).state.canStop; i++) await tick();
  assert.equal(app.sessions['collection:7'], undefined);
  assert.deepEqual(app.records.get(7).snapshots, retained.snapshots);
  const next = await start();
  assert.equal(next.ok, true, next.error);
  assert.notEqual(next.state.runId, first.state.runId);
  assert.equal((await stop(first.state.runId)).ok, false);
  assert.equal((await stop(next.state.runId)).ok, true);
});

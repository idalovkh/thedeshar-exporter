import assert from 'node:assert/strict';
import test from 'node:test';
import { createRunJournal, journalReport } from '../src/lib/run-journal.js';
import { createProblemReportStore } from '../src/lib/problem-report-store.js';

const startedAt = '2026-11-15T13:00:00.000Z';
const book = { title: 'Book', rootUrl: 'https://progressme.ru/cabinet/school/materials/book/71/content?secret=yes' };
const run = { runId: 'run-001', workspaceId: 'workspace-1', startedAt, book, extensionVersion: '1.2.3' };
const waiting = { stage: 'open_lesson', status: 'waiting', at: startedAt };

function memoryStorage() {
  const values = {};
  return {
    get: async key => ({ [key]: structuredClone(values[key]) }),
    set: async rows => Object.assign(values, structuredClone(rows)),
    remove: async key => { delete values[key]; },
  };
}

test('a killed worker retains the pending command, real start, previous failed attempt and observed interruption', async () => {
  const storage = memoryStorage();
  const original = createRunJournal({ storage });
  await original.begin(run);
  await original.append(run.runId, [{ ...waiting, command: 'OPEN_MATERIAL_ITEM', commandPhase: 'sent', commandNumber: 1 }]);
  const cold = createRunJournal({ storage });
  await cold.recover();
  const report = journalReport(await cold.latest(run.workspaceId));
  assert.equal(report.runId, run.runId);
  assert.equal(report.startedAt, startedAt);
  assert.equal(report.status, 'interrupted');
  assert.equal(report.stopCause, 'run_owner_missing');
  assert.equal(report.events.at(-1).commandPhase, 'sent');
  assert.equal(report.persistedThroughSeq, report.events.at(-1).seq);
  assert.ok(!JSON.stringify(report).includes('secret'));
  await cold.begin({ ...run, runId: 'run-002' });
  assert.equal((await cold.list()).length, 2);
  assert.equal((await cold.latest(run.workspaceId)).runId, 'run-002');
});

test('log caps preserve the earliest failure, last confirmed save and pending command; duplicate delivery stays idempotent', async () => {
  const storage = memoryStorage();
  const journal = createRunJournal({ storage });
  await journal.begin(run);
  await journal.append(run.runId, [{ ...waiting, status: 'failed', reason: 'navigation_timeout' }]);
  await journal.append(run.runId, [{ ...waiting, stage: 'save_page', status: 'saved' }]);
  await journal.append(run.runId, [{ ...waiting, command: 'OPEN_MATERIAL_ITEM', commandPhase: 'sent', commandNumber: 1 }]);
  await journal.append(run.runId, Array(600).fill(waiting), { batchSequence: 1 });
  const first = await journal.get(run.runId);
  assert.ok(first.omittedEvents > 0);
  await journal.append(run.runId, [waiting], { batchSequence: 1 });
  const after = journalReport(await journal.get(run.runId));
  assert.equal(first.persistedThroughSeq, after.persistedThroughSeq);
  assert.ok(after.events.some(e => e.reason === 'navigation_timeout'));
  assert.ok(after.events.some(e => e.status === 'saved'));
  assert.ok(after.events.some(e => e.command === 'OPEN_MATERIAL_ITEM'));
});

test('replaying an acknowledged media batch after store restart cannot double count attempts', async () => {
  const sessionStorage = memoryStorage();
  const store = createProblemReportStore({ sessionStorage });
  const identity = await store.begin(1, { ownerTabId: 2, book, kind: 'download' });
  const batch = { ...identity, ownerTabId: 2, events: [{ stage: 'files', status: 'started', assetId: 'asset-1' }], batchSequence: 1 };
  await store.append(1, batch);
  const reopened = createProblemReportStore({ sessionStorage });
  await reopened.append(1, batch);
  assert.equal((await reopened.get(1)).report.downloadSummary.attempts, 1);
});

test('heavy later activity retains the context of the first failure and terminal run history is bounded', async () => {
  const journal = createRunJournal({ storage: memoryStorage() });
  await journal.begin(run);
  await journal.append(run.runId, [
    { ...waiting, command: 'OPEN_MATERIAL_ITEM', commandPhase: 'sent', commandNumber: 7 },
    { ...waiting, command: 'OPEN_MATERIAL_ITEM', commandPhase: 'acknowledged', commandNumber: 7 },
    { ...waiting, status: 'failed', reason: 'navigation_timeout' },
  ]);
  for (let i = 0; i < 3; i++) {
    await journal.append(run.runId, [{ ...waiting, command: 'NAVIGATE_SOURCE', commandPhase: 'sent', commandNumber: 8 + i },
      { ...waiting, command: 'NAVIGATE_SOURCE', commandPhase: 'acknowledged', commandNumber: 8 + i }, ...Array(242).fill(waiting)]);
  }
  const evidence = journalReport(await journal.get(run.runId));
  assert.deepEqual(evidence.events.filter(e => e.commandNumber === 7).map(e => e.commandPhase), ['sent', 'acknowledged']);
  assert.equal(evidence.firstFailureSeq, 3);
  await journal.finish(run.runId, { status: 'failed' });
  for (let i = 0; i < 13; i++) {
    const runId = 'retry-' + i;
    await journal.begin({ ...run, runId });
    await journal.finish(runId, { status: 'finished' });
  }
  assert.equal((await journal.list()).length, 12);
  assert.equal(await journal.get(run.runId), null);
});

test('failure to write the journal exposes RAM-only tail and last disk confirmation, then recovers it', async () => {
  const storage = memoryStorage();
  const journal = createRunJournal({ storage });
  await journal.begin(run);
  await journal.append(run.runId, [waiting]);
  const write = storage.set;
  storage.set = async () => { throw Error('quota'); };
  await journal.append(run.runId, [waiting]);
  const live = journalReport(await journal.get(run.runId));
  assert.equal(live.lastSeq, 2);
  assert.equal(live.persistedThroughSeq, 1);
  assert.equal(live.storageError, true);
  const cold = createRunJournal({ storage });
  assert.equal((await cold.get(run.runId)).lastSeq, 1);
  storage.set = write;
  await journal.finish(run.runId, { status: 'cancelled', stopCause: 'tab_closed' });
  assert.equal((await cold.get(run.runId)).persistedThroughSeq, 2);
});

test('compacting media batches preserves download totals and idempotent retry counts', async () => {
  const journal = createRunJournal({ storage: memoryStorage() });
  await journal.begin({ ...run, kind: 'download' });
  for (let batch = 0; batch < 7; batch++) {
    const events = Array.from({ length: 50 }, (_, index) => ({ stage: 'files', status: 'downloaded', receivedBytes: 3, assetId: 'asset-' + (batch * 50 + index) }));
    await journal.append(run.runId, events, { batchSequence: batch + 1 });
  }
  const report = journalReport(await journal.get(run.runId));
  assert.ok(report.omittedEvents > 0);
  assert.equal(report.downloadSummary.total, 350);
  assert.equal(report.downloadSummary.downloaded, 350);
  assert.equal(report.downloadSummary.receivedBytes, 1050);
});

test('a terminal failure keeps the failing operation and its initiating observation past cleanup', async () => {
  const journal = createRunJournal({ storage: memoryStorage() });
  await journal.begin(run);
  const firstFailure = { ...waiting, status: 'failed', reason: 'navigation_timeout' };
  const failure = { stage: 'open_lesson', reason: 'source_unavailable', stopCause: 'target_unconfirmed' };
  await journal.append(run.runId, [firstFailure, { stage: 'finish', status: 'ready', command: 'END_COLLECTION', commandPhase: 'acknowledged', commandNumber: 2 }]);
  await journal.finish(run.runId, { status: 'failed', firstFailure, failure, stopCause: failure.stopCause });
  const report = journalReport(await journal.get(run.runId));
  assert.equal(report.stage, 'open_lesson');
  assert.equal(report.collection.firstFailure.reason, 'navigation_timeout');
  assert.equal(report.collection.failure.reason, 'source_unavailable');
  assert.equal(report.stopCause, 'target_unconfirmed');
});

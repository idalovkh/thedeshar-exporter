import { diagnosticPageUrl } from './navigation-diagnostics.js';
import { knownReportPlatform } from './report-environment.js';
import { appendProblemEvent, createProblemReport, projectProblemEvent } from './problem-report.js';

const indexKey = 'diagnostic-run-index-v1';
const rowKey = id => 'diagnostic-run-v1:' + id;
const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(id);
const at = () => new Date().toISOString();
const timestamp = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value));
const commands = new Set(['GET_STATE', 'GET_NAVIGATION', 'BEGIN_COLLECTION', 'CLEAR_CAPTURE', 'START_CAPTURE', 'STOP_CAPTURE', 'SAVE_COLLECTION',
  'END_COLLECTION', 'OPEN_MATERIAL_ITEM', 'OPEN_CONFIRMED_LESSON', 'PREPARE_BOOK', 'NAVIGATE_SOURCE',
  'RETRY_SOURCE_NAVIGATION', 'RETRY_DEFINITION_REQUEST', 'REPLACE_SOURCE_TAB', 'TAKE_SNAPSHOT']);
const stopCauses = new Set(['user_stop', 'tab_closed', 'run_owner_missing', 'replacement_unsupported', 'storage_error', 'source_left_page', 'target_unconfirmed', 'recovery_deadline', 'protocol_unverified']);
const terminal = new Set(['finished', 'failed', 'cancelled', 'interrupted']);
const maxFinishedRuns = 12;
const maxEvents = 240;
const maxEventBytes = 448 * 1024;
const encoder = new TextEncoder();
const sizeOf = value => encoder.encode(JSON.stringify(value)).length;

function summary(row) {
  const { runId, workspaceId, book, kind, startedAt, status, finishedAt } = row;
  return { runId, workspaceId, book, kind, startedAt, status, ...(finishedAt ? { finishedAt } : {}) };
}

function trim(row) {
  const firstFailure = row.events.find(event => event.status === 'failed');
  const preceding = firstFailure ? row.events.slice(0, row.events.indexOf(firstFailure)) : [];
  const keep = new Set([row.events[0], firstFailure, preceding.findLast(event => event.commandPhase === 'sent'),
    preceding.findLast(event => event.commandPhase === 'acknowledged'),
    preceding.findLast(event => event.commandPhase === 'rejected'), preceding.at(-1),
    row.events.findLast(event => event.status === 'saved' && !event.command),
    row.events.findLast(event => event.commandPhase === 'sent'),
    row.events.findLast(event => event.commandPhase === 'acknowledged'),
    row.events.findLast(event => event.status === 'retrying'), row.events.at(-1)]);
  let bytes = 0;
  const retained = new Set();
  for (const event of keep) if (event) { bytes += sizeOf(event); retained.add(event); }
  for (let index = row.events.length - 1; index >= 0 && retained.size < maxEvents; index--) {
    const event = row.events[index];
    if (retained.has(event)) continue;
    const length = sizeOf(event);
    if (bytes + length > maxEventBytes) continue;
    retained.add(event);
    bytes += length;
  }
  row.omittedEvents += row.events.length - retained.size;
  row.events = row.events.filter(event => retained.has(event));
}

function projectEvent(input) {
  const event = projectProblemEvent(input);
  if (!event) return null;
  if (commands.has(input.command) && ['sent', 'acknowledged', 'rejected'].includes(input.commandPhase) &&
      Number.isSafeInteger(input.commandNumber) && input.commandNumber > 0) {
    Object.assign(event, { command: input.command, commandPhase: input.commandPhase, commandNumber: input.commandNumber });
  }
  const guard = diagnosticPageUrl(input.guardedUrl);
  if (guard) event.guardedUrl = guard;
  if (typeof input.operationId === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(input.operationId)) event.operationId = input.operationId;
  if (['user_stop', 'tab_closed', 'source_left_page'].includes(input.stopTrigger)) event.stopTrigger = input.stopTrigger;
  return event;
}

export function journalReport(row) {
  if (!validId(row?.runId)) return null;
  const events = [];
  for (const input of row.events || []) {
    const projected = projectEvent(input);
    if (projected && Number.isSafeInteger(input.seq) && input.seq > 0) events.push({ ...projected, seq: input.seq });
  }
  const firstFailure = events.find(event => event.status === 'failed');
  const report = createProblemReport({ ...row, kind: undefined, collectionDiagnostics: row.failure || row.firstFailure ? {
    version: 1, events: [], failure: row.failure, firstFailure: row.firstFailure, extensionVersion: row.extensionVersion,
  } : null });
  const failedStage = row.status === 'failed' || row.status === 'cancelled'
    ? report.collection?.failure?.stage || events.findLast(event => ['failed', 'cancelled'].includes(event.status) && event.stage !== 'export')?.stage
    : undefined;
  return { ...report, version: 3, kind: ['download', 'connection'].includes(row.kind) ? row.kind : 'collection',
    runId: row.runId, ...(validId(row.parentRunId) ? { parentRunId: row.parentRunId } : {}),
    generatedAt: at(), ...(knownReportPlatform(row.platform) ? { platform: row.platform } : {}), startedAt: report.startedAt,
    ...(timestamp(row.finishedAt) ? { finishedAt: row.finishedAt } : {}), ...(timestamp(row.interruptionDetectedAt) ? { interruptionDetectedAt: row.interruptionDetectedAt } : {}),
    status: terminal.has(row.status) ? row.status : 'running', stage: failedStage || events.at(-1)?.stage || report.stage,
    ...(stopCauses.has(row.stopCause) ? { stopCause: row.stopCause } : {}),
    ...(firstFailure ? { firstFailureSeq: firstFailure.seq } : {}),
    lastSeq: row.lastSeq, persistedThroughSeq: row.persistedThroughSeq,
    persisted: row.persisted === true, storageError: row.storageError === true,
    events, omittedEvents: row.omittedEvents };
}

/** The background worker owns writes. Other extension pages may open a read-only instance. */
export function createRunJournal({ storage = globalThis.chrome?.storage?.local } = {}) {
  let pending = Promise.resolve();
  const memory = new Map(); // Also retains a bounded live copy if a disk write fails.
  let index = [];
  function ordered(operation) {
    const task = pending.then(operation);
    pending = task.catch(() => {});
    return task;
  }
  async function readIndex() {
    const saved = (await storage.get(indexKey))[indexKey] || [];
    const unsaved = [...memory.values()].filter(row => !row.persisted).map(summary);
    index = [...unsaved.reverse(), ...saved.filter(row => !unsaved.some(item => item.runId === row.runId))]
      .sort((left, right) => right.startedAt.localeCompare(left.startedAt));
    return index;
  }
  async function read(runId) {
    if (!validId(runId)) return null;
    return memory.get(runId) || (await storage.get(rowKey(runId)))[rowKey(runId)] || null;
  }
  async function save(row, updateIndex) {
    const previousSeq = row.persistedThroughSeq;
    try {
      if (updateIndex || !row.persisted) {
        await readIndex();
        const existing = index.findIndex(item => item.runId === row.runId);
        if (existing < 0) index.unshift(summary(row));
        else index[existing] = summary(row);
        // A long-running job finishing after newer jobs still gets one place in recent history.
        const otherCompleted = index.filter(item => item.runId !== row.runId && terminal.has(item.status));
        const expired = otherCompleted.slice(maxFinishedRuns - Number(terminal.has(row.status)));
        index = index.filter(item => !expired.some(old => old.runId === item.runId));
        for (const item of expired) {
          await storage.remove(rowKey(item.runId));
          memory.delete(item.runId);
        }
        row.persisted = true;
        row.persistedThroughSeq = row.lastSeq;
        await storage.set({ [rowKey(row.runId)]: row, [indexKey]: index });
      } else {
        row.persistedThroughSeq = row.lastSeq;
        await storage.set({ [rowKey(row.runId)]: row });
      }
    } catch {
      row.persisted = false;
      row.storageError = true;
      row.persistedThroughSeq = previousSeq;
    }
    memory.set(row.runId, row);
    const completed = [...memory.values()].filter(item => terminal.has(item.status))
      .sort((left, right) => right.startedAt.localeCompare(left.startedAt));
    for (const item of completed.slice(maxFinishedRuns)) memory.delete(item.runId);
    return row;
  }
  function begin(input) {
    return ordered(async () => {
      if (!validId(input.runId) || !validId(input.workspaceId)) throw new Error('Недействительный идентификатор попытки.');
      const existing = await read(input.runId).catch(() => null);
      if (existing) return;
      const { book, browserVersion, extensionVersion } = createProblemReport(input);
      const row = { runId: input.runId, workspaceId: input.workspaceId, kind: ['download', 'connection'].includes(input.kind) ? input.kind : 'collection',
        ...(validId(input.parentRunId) ? { parentRunId: input.parentRunId } : {}),
        book, extensionVersion, browserVersion,
        ...(knownReportPlatform(input.platform) ? { platform: input.platform } : {}),
        startedAt: timestamp(input.startedAt) ? input.startedAt : at(), status: 'running', lastSeq: 0, persistedThroughSeq: 0,
        omittedEvents: 0, events: [] };
      await save(row, true);
    });
  }
  function append(runId, events, { batchSequence } = {}) {
    return ordered(async () => {
      const row = await read(runId);
      if (!row || terminal.has(row.status)) return;
      if (batchSequence !== undefined) {
        if (!Number.isSafeInteger(batchSequence) || batchSequence < 1) throw new Error('Недействительный номер пакета отчёта.');
        if (batchSequence <= (row.batchSequence || 0)) return;
        row.batchSequence = batchSequence;
      }
      let media = row.kind === 'download' ? createProblemReport({ events: row.events, downloadSummary: row.downloadSummary }) : null;
      for (const input of events) {
        const event = projectEvent(input);
        if (!event) continue;
        if (media) media = appendProblemEvent(media, event);
        row.events.push({ ...event, seq: ++row.lastSeq });
      }
      trim(row);
      if (media) row.downloadSummary = { ...media.downloadSummary, omittedEvents: row.omittedEvents };
      await save(row);
    });
  }
  async function close(row, options) {
    if (!row || terminal.has(row.status) || !terminal.has(options.status)) return;
    row.status = options.status;
    if (options.status === 'interrupted') row.interruptionDetectedAt = at();
    else row.finishedAt = timestamp(options.finishedAt) ? options.finishedAt : at();
    if (stopCauses.has(options.stopCause)) row.stopCause = options.stopCause;
    if (options.failure || options.firstFailure) {
      const collection = createProblemReport({ collectionDiagnostics: { version: 1, events: [],
        failure: options.failure, firstFailure: options.firstFailure } }).collection;
      if (collection?.failure) row.failure = collection.failure;
      if (collection?.firstFailure) row.firstFailure = collection.firstFailure;
    }
    if (options.downloadSummary) row.downloadSummary = createProblemReport({ downloadSummary: options.downloadSummary }).downloadSummary;
    await save(row, true);
  }
  const finish = (runId, options) => ordered(async () => close(await read(runId), options));
  const recover = ({ kind, activeIds = [] } = {}) => ordered(async () => {
    for (const item of await readIndex()) {
      if ((kind ? item.kind === kind : item.kind !== 'download') && item.status === 'running' && !activeIds.includes(item.runId)) {
        await close(await read(item.runId), { status: 'interrupted', stopCause: 'run_owner_missing' });
      }
    }
  });
  const list = () => ordered(async () => {
    try { return structuredClone(await readIndex()); }
    catch (error) {
      if (!memory.size) throw error;
      return [...memory.values()].reverse().map(summary);
    }
  });
  const get = runId => ordered(async () => structuredClone(await read(runId)));
  async function latest(workspaceId) {
    const item = (await list()).find(row => row.workspaceId === workspaceId);
    return item ? get(item.runId) : null;
  }
  return { begin, append, finish, recover, get, latest, list };
}

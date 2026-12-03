import assert from 'node:assert/strict';
import test from 'node:test';
import { createOffscreenArchiveJobs } from '../src/offscreen/archive.js';
import { memoryOPFS } from './disk-spool-fixture.mjs';

const rootUrl = 'https://progressme.ru/cabinet/school/materials/book/71/content';
const sectionUrl = 'https://progressme.ru/lesson-editor/book/71/lesson/5/section/6';
const summary = {
  exportRevision: 4, warnings: [], dropped: 0,
  collection: { status: 'finished', rootUrl, title: 'Книга', expected: [rootUrl, sectionUrl],
    visited: [rootUrl, sectionUrl], failed: [], items: [
      { kind: 'lesson', lessonId: '5', status: 'visited', url: sectionUrl },
      { kind: 'section', lessonId: '5', status: 'visited', url: sectionUrl },
    ] },
};

function fixture({ request, diagnostic, media = false, failWrites = false, origin = 'https://progressme.ru' } = {}) {
  const disk = memoryOPFS({ failWrites });
  const onOrigin = url => url.replace('https://progressme.ru', origin);
  const snapshots = [{ url: onOrigin(rootUrl), title: 'Книга' }, { url: onOrigin(sectionUrl), title: 'Урок',
    blocks: [{ text: 'Сохранённое упражнение' }],
    assets: Array.isArray(media) ? media : Array.from({ length: Number(media) }, (_, index) => `https://media.example.org/file-${index}.mp3`) }];
  const messages = [];
  let done;
  const terminal = new Promise(resolve => { done = resolve; });
  const jobs = createOffscreenArchiveJobs({ storage: disk.storage, locks: null, async send(message) {
    messages.push(message);
    if (message.type === 'OFFSCREEN_EXPORT_DONE') done(message);
    if (message.type === 'OFFSCREEN_EXPORT_DIAGNOSTIC') return diagnostic ? diagnostic(message) : { ok: true, batchSequence: message.batchSequence };
    if (message.type !== 'OFFSCREEN_EXPORT_REQUEST') return { ok: true };
    const reply = request?.(message);
    if (reply !== undefined) return reply;
    const { operation, payload } = message;
    if (operation === 'GET_EXPORT_INFO') return { ok: true, revision: 4, snapshotCount: snapshots.length, captureCount: 0 };
    if (operation === 'GET_EXPORT_RECORDS') return { ok: true, revision: 4, total: snapshots.length,
      nextOffset: payload.offset + 1, records: [snapshots[payload.offset]] };
    if (operation === 'CHECK_MEDIA_PERMISSIONS') return { ok: true, missing: [] };
    if (operation === 'HAS_MEDIA_PERMISSION') return { ok: true, allowed: true };
    return { ok: true, info: null };
  } });
  return { ...disk, jobs, terminal, messages };
}

function mockMedia({ mock }, response) {
  const fetch = globalThis.fetch;
  return mock.method(globalThis, 'fetch', async (url, options) => new URL(url).protocol === 'blob:'
    ? fetch(url, options) : response(url, options));
}

const audio = () => new Response('ID3audio', { headers: { 'content-type': 'audio/mpeg' } });

test('media permission preflight uses request hosts discovered in archived records', async t => {
  const aliasHost = 'https://media-y.progressme.ru/*';
  const cdnHost = 'https://media.example.org/*';
  const fetch = mockMedia(t, audio);
  const { jobs, terminal, messages, root } = fixture({
    media: ['/files/LessonExerciseImages/12345678-1234-5678-1234-567812345678.png', 'https://media.example.org/file.mp3'],
    request({ operation, payload }) {
      if (operation === 'CHECK_MEDIA_PERMISSIONS') {
        assert.deepEqual(payload.origins, [aliasHost, cdnHost]);
        return { ok: true, missing: [aliasHost, cdnHost] };
      }
      if (operation === 'HAS_MEDIA_PERMISSION') return { ok: true, allowed: false };
    },
  });
  jobs.start({ jobId: 'missing-access', summary });
  assert.deepEqual(await terminal, { type: 'OFFSCREEN_EXPORT_DONE', jobId: 'missing-access', status: 'permission', origins: [aliasHost, cdnHost] });
  assert.equal(fetch.mock.callCount(), 0);
  assert.ok(!messages.some(message => message.operation === 'HAS_MEDIA_PERMISSION'));
  assert.equal((await root.getDirectoryHandle('export-spool-v1'))._entries.size, 0);
});

test('permission lost after media preflight cannot produce a ZIP', async t => {
  const host = 'https://media.example.org/*';
  const fetch = mockMedia(t, audio);
  const { jobs, terminal, root } = fixture({ media: true, request({ operation }) {
    if (operation === 'HAS_MEDIA_PERMISSION') return { ok: true, allowed: false };
  } });
  jobs.start({ jobId: 'revoked-access', summary });
  assert.deepEqual(await terminal, { type: 'OFFSCREEN_EXPORT_DONE', jobId: 'revoked-access', status: 'permission', origins: [host] });
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal((await root.getDirectoryHandle('export-spool-v1'))._entries.size, 0);
});

test('revocation after the cached origin check prevents an otherwise partially successful ZIP', async t => {
  const lostOrigin = 'https://other-media.example.org/*';
  const fetch = mockMedia(t, url => url.includes('other-media') ? new Response(null, { status: 403 }) : audio());
  let checks = 0;
  const { jobs, terminal, root } = fixture({
    media: ['https://media.example.org/file.mp3', 'https://other-media.example.org/file.mp3'],
    request({ operation }) {
      if (operation === 'CHECK_MEDIA_PERMISSIONS') return { ok: true, missing: ++checks === 1 ? [] : [lostOrigin] };
    },
  });
  jobs.start({ jobId: 'partially-revoked-access', summary });
  assert.deepEqual(await terminal, { type: 'OFFSCREEN_EXPORT_DONE', jobId: 'partially-revoked-access',
    status: 'permission', origins: [lostOrigin] });
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal((await root.getDirectoryHandle('export-spool-v1'))._entries.size, 0);
});

test('all media failing yields a verified text-only book and a separate omissions list', async t => {
  mockMedia(t, () => new Response(null, { status: 403 }));
  const { jobs, terminal, root } = fixture({ media: true });
  jobs.start({ jobId: 'failed-media', summary });
  const result = await terminal;
  assert.equal(result.status, 'ready');
  assert.equal(result.result.loaded, 0);
  assert.equal(result.result.missing, 1);
  assert.match(result.result.omissionsText, /file-0.mp3/);
  const archive = await (await globalThis.fetch(result.result.url)).text();
  assert.match(archive, /Сохранённое упражнение/);
  assert.match(archive, /"missingAssets":1/);
  await jobs.release('failed-media');
  assert.equal((await root.getDirectoryHandle('export-spool-v1'))._entries.size, 0);
});

test('a white-label archive uses only its worker-authorized source origin', async () => {
  const origin = 'https://test-school.example';
  const root = rootUrl.replace('https://progressme.ru', origin);
  const section = sectionUrl.replace('https://progressme.ru', origin);
  const custom = { ...summary, collection: { ...summary.collection, rootUrl: root,
    expected: [root, section], visited: [root, section],
    items: summary.collection.items.map(item => ({ ...item, url: section, title: 'Авторский заголовок' })) } };
  const { jobs, terminal } = fixture({ origin });
  assert.equal(jobs.start({ jobId: 'mismatch', summary: custom, source: { url: rootUrl } }).ok, false);
  assert.equal(jobs.start({ jobId: 'job-123', summary: custom, source: { url: root } }).ok, true);
  const { status, result } = await terminal;
  assert.equal(status, 'ready');
  const zip = await (await fetch(result.url)).text();
  assert.match(zip, /"capturedRoutes":2/);
  assert.match(zip, /"title":"Авторский заголовок"/);
  await jobs.release('job-123');
});

test('offscreen streams an archive with verified media to disk and retains only its output until release', async t => {
  mockMedia(t, audio);
  const { jobs, terminal, messages, root, stats } = fixture({ media: true });
  assert.equal(jobs.hasJob('job-123'), false);
  assert.deepEqual(jobs.start({ jobId: 'job-123', summary }), { ok: true });
  assert.equal(jobs.hasJob('job-123'), true);
  assert.equal(jobs.start({ jobId: 'job-123', summary }).ok, false);
  const { status, result } = await terminal;
  assert.equal(status, 'ready');
  assert.equal(result.revision, 4);
  assert.equal(result.loaded, 1);
  assert.equal(result.missing, 0);
  assert.match(result.filename, /^Книга-.*\.zip$/);
  const blob = await (await fetch(result.url)).blob();
  assert.equal(blob.size, result.bytes);
  assert.deepEqual([...new Uint8Array(await blob.slice(0, 4).arrayBuffer())], [80, 75, 3, 4]);
  const text = await blob.text();
  assert.match(text, /Сохранённое упражнение/);
  assert.match(text, /manifest.json/);
  assert.match(text, /ID3audio/);
  assert.equal(stats.wholeReads, 0);
  assert.equal(messages.some(message => message.operation === 'HAS_MEDIA_PERMISSION' && message.payload.origin === 'https://media.example.org/*'), true);
  assert.equal(messages.some(message => message.events?.some(event => event.stage === 'files' && event.status === 'downloaded')), true);
  assert.equal(messages.some(message => message.progress?.title === 'Проверка ZIP'), true);
  const parent = await root.getDirectoryHandle('export-spool-v1');
  assert.equal(parent._entries.size, 1);
  await jobs.release('job-123');
  assert.equal(jobs.hasJob('job-123'), false);
  assert.equal(parent._entries.size, 0);
  await assert.rejects(fetch(result.url));
});

test('diagnostics use bounded ordered batches and flush before archive handoff', async t => {
  mockMedia(t, url => url.endsWith('/file-0.mp3') ? audio() : new Response(null, { status: 403 }));
  const { jobs, terminal, messages } = fixture({ media: 141 });
  jobs.start({ jobId: 'job-123', summary });
  const { status, result } = await terminal;
  assert.equal(status, 'ready');
  const batches = messages.filter(message => message.type === 'OFFSCREEN_EXPORT_DIAGNOSTIC').map(message => message.events);
  assert.ok(batches.length >= 3);
  assert.ok(batches.every(batch => batch.length > 0 && batch.length <= 64));
  const events = batches.flat();
  assert.equal(events.filter(event => event.reason === 'http_error').length, 140);
  assert.equal(events[0].stage, 'hydrate');
  assert.equal(events.at(-1).stage, 'zip');
  assert.equal(events.at(-1).status, 'finished');
  assert.equal(messages.at(-1).type, 'OFFSCREEN_EXPORT_DONE');
  assert.equal(result.missing, 140);
  await jobs.release('job-123');
});

test('cancellation interrupts a pending worker read and clears its spool without a ZIP', async () => {
  let reading;
  const pending = new Promise(resolve => { reading = resolve; });
  const { jobs, terminal, root } = fixture({ request({ operation }) {
    if (operation === 'GET_EXPORT_RECORDS') {
      reading();
      return new Promise(() => {});
    }
  } });
  jobs.start({ jobId: 'job-123', summary });
  await pending;
  assert.deepEqual(jobs.cancel('job-123'), { ok: true });
  await jobs.release('job-123');
  assert.equal((await root.getDirectoryHandle('export-spool-v1'))._entries.size, 0);
  const result = await terminal;
  assert.equal(result.status, 'cancelled');
  assert.equal(result.result, undefined);
});

test('failed writes and a newer collection revision cannot leave a downloadable ZIP', async () => {
  for (const [fixtureOptions, code] of [
    [{ failWrites: true }, 'storage_error'],
    [{ request() {} }, 'export_changed'],
  ]) {
    if (code === 'export_changed') {
      let reads = 0;
      fixtureOptions.request = ({ operation }) => {
        if (operation === 'GET_EXPORT_INFO' && ++reads === 2) return { ok: true, revision: 5 };
      };
    }
    const { jobs, terminal, root } = fixture(fixtureOptions);
    jobs.start({ jobId: 'job-123', summary });
    const result = await terminal;
    assert.equal(result.status, 'failed');
    assert.equal(result.code, code);
    assert.equal(result.result, undefined);
    assert.equal((await root.getDirectoryHandle('export-spool-v1'))._entries.size, 0);
  }
});

test('a report uses the same release lifecycle without requesting book data', async () => {
  const { jobs, messages } = fixture();
  const report = { status: 'failed', events: [{ stage: 'book' }] };
  const response = jobs.report({ jobId: 'report-123', report, filename: 'problem-report.json' });
  assert.equal(response.ok, true);
  assert.deepEqual(await (await fetch(response.url)).json(), report);
  assert.equal(messages.length, 0);
  assert.equal(jobs.start({ jobId: 'report-123', summary }).ok, false);
  await jobs.release('report-123');
  await assert.rejects(fetch(response.url));
});

test('offscreen retries a lost receipt with the same sequence and keeps the disk quota evidence', async () => {
  let calls = 0;
  const { jobs, terminal, messages } = fixture({ failWrites: true, diagnostic(message) {
    if (++calls === 1) throw new Error('port closed');
    return { ok: true, batchSequence: message.batchSequence };
  } });
  jobs.start({ jobId: 'retry-receipt', summary });
  await terminal;
  const batches = messages.filter(m => m.type === 'OFFSCREEN_EXPORT_DIAGNOSTIC');
  assert.deepEqual(batches.map(m => m.batchSequence), [1, 1]);
  assert.deepEqual(batches[0].events, batches[1].events);
  assert.equal(batches[1].events.at(-1).storageCause, 'QuotaExceededError');
});

test('unacknowledged archive diagnostics are counted at completion', async () => {
  const { jobs, terminal, messages } = fixture({ failWrites: true, diagnostic: () => ({ ok: false }) });
  jobs.start({ jobId: 'missing-receipt', summary });
  const done = await terminal;
  const batches = messages.filter(m => m.type === 'OFFSCREEN_EXPORT_DIAGNOSTIC');
  assert.equal(batches.length, 3);
  assert.equal(done.unconfirmedEvents, batches[0].events.length);
});

test('a denied media file retains the final HTTP evidence in the archive report', async t => {
  mockMedia(t, () => new Response(null, { status: 403, headers: { 'content-type': 'text/plain','content-length':'5' } }));
  const { jobs, terminal, messages } = fixture({ media: true });
  jobs.start({ jobId: 'failed-evidence', summary });
  await terminal;
  const failure = messages.flatMap(row => row.events || []).find(event => event.reason === 'http_error');
  assert.equal(failure.httpStatus, 403);
  assert.equal(failure.attempt, 1);
  assert.equal(failure.declaredBytes, 5);
  assert.equal(failure.receivedBytes, 0);
  assert.equal(failure.mimeType, 'text/plain');
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { createInlineCollectionRunner } from '../src/lib/inline-collection-runner.js';
import { withCollectionTransitions } from './collection-transition-fixture.js';
import { resumeSection, savedResumeState } from './resume-ui-fixture.js';

const bookUrl = 'https://progressme.ru/cabinet/school/materials/book/71/content';
const book = { rootUrl: bookUrl, title: 'Test book' };
const args = { sourceTabId: 7, workspaceId: 'book-71', book, mode: 'new' };
const tick = () => new Promise(resolve => setImmediate(resolve));
const bookNavigation = { url: bookUrl, kind: 'book', materialId: '71', documentToken: 'inline-document-0001', items: [] };

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test('an inline run reserves its source before preflight and retains the lock through cancellation and cleanup', async () => {
  const started = deferred();
  const navigation = deferred();
  const finish = deferred();
  const calls = [];
  const runner = createInlineCollectionRunner({
    async request(run, type, payload) {
      calls.push({ source: run.sourceTabId, type, payload });
      if (run.sourceTabId === 8) return { navigation: { ...bookNavigation, blocked: true, blockedReasonCode: 'lesson_button' } };
      started.resolve();
      return navigation.promise;
    },
    async onFinish(run) {
      if (run.sourceTabId === 7) await finish.promise;
    },
  });

  const first = runner.start(args);
  assert.equal(first.active, true);
  assert.equal(first.status, 'starting');
  assert.equal(runner.get(7), first);
  assert.throws(() => runner.start({ ...args, workspaceId: 'other-book' }), { code: 'collection_locked' });
  assert.equal(runner.stop(7, 'other-book'), false);
  await started.promise;
  const other = runner.start({ ...args, sourceTabId: 8, workspaceId: 'book-2' });
  await other.promise;
  assert.equal(other.status, 'error');
  assert.equal(other.report.diagnostics.failure.blockedReasonCode, 'lesson_button');
  assert.equal(calls[0].payload.requestId, first.id);
  assert.notEqual(first.id, other.id);
  assert.equal(runner.stop(7, 'book-71'), true);
  navigation.resolve({ navigation: bookNavigation });
  await tick();
  assert.equal(first.active, true, 'checkpoint and report cleanup still own the source');
  assert.throws(() => runner.start(args), { code: 'collection_locked' });
  finish.resolve();
  await first.promise;
  assert.equal(first.active, false);
  assert.equal(first.status, 'paused');
  assert.equal(first.report.status, 'cancelled');
  assert.equal(runner.stop(7, 'book-71'), false);
  assert.equal(calls.some(call => call.type === 'BEGIN_COLLECTION'), false);
  runner.forget(7);
  assert.equal(runner.get(7), undefined);
});

test('the inline runner preserves collection and request identity through cleanup after a failed checkpoint', async () => {
  const calls = [];
  const stages = [];
  const runner = createInlineCollectionRunner({
    extensionVersion: '1.1.0',
    async request(run, type, payload) {
      calls.push({ type, payload, collectionId: run.collectionId });
      if (type === 'GET_NAVIGATION') return { navigation: bookNavigation };
      if (type === 'BEGIN_COLLECTION') return { collectionId: 'inline-collection-0001' };
      if (type === 'SAVE_COLLECTION') throw new Error('Checkpoint storage unavailable.');
      return { ok: true };
    },
    onChange(run) { stages.push(run.status); },
    onFinish(run) { assert.equal(run.active, true); },
  });

  const run = runner.start(args);
  await run.promise;
  assert.equal(run.active, false);
  assert.equal(run.status, 'error');
  assert.equal(run.report.status, 'failed');
  assert.equal(run.report.diagnostics.extensionVersion, '1.1.0');
  assert.equal(run.report.diagnostics.failure.reason, 'operation_failed');
  assert.equal(calls.find(call => call.type === 'BEGIN_COLLECTION').payload.requestId, run.id);
  assert.deepEqual(calls.filter(call => ['CLEAR_CAPTURE', 'SAVE_COLLECTION', 'END_COLLECTION'].includes(call.type))
    .map(call => [call.type, call.payload.collectionId, call.collectionId]), [
    ['CLEAR_CAPTURE', 'inline-collection-0001', 'inline-collection-0001'],
    ['SAVE_COLLECTION', 'inline-collection-0001', 'inline-collection-0001'],
    ['SAVE_COLLECTION', 'inline-collection-0001', 'inline-collection-0001'],
    ['END_COLLECTION', 'inline-collection-0001', 'inline-collection-0001'],
  ]);
  assert.ok(stages.includes('running'));
  assert.equal(stages.at(-1), 'error');
});

test('continuing exposes the current lesson and section only for the selected book without clearing saved pages', async () => {
  const calls = [], progress = [];
  const navigation = {
    url: resumeSection, kind: 'lesson', materialId: '71', lessonId: '8', title: 'Lesson eight',
    documentToken: 'inline-document-0001',
    items: [{ kind: 'section', active: true, title: 'Section nine' }],
  };
  const runner = createInlineCollectionRunner({
    async request(_run, type, payload) {
      calls.push({ type, payload });
      if (type === 'GET_NAVIGATION') {
        return { navigation: payload.expectedUrl ? {
          ...navigation, url: navigation.url.replace('/book/71/', '/book/72/'), materialId: '72', title: 'Other book lesson',
        } : navigation };
      }
      if (type === 'BEGIN_COLLECTION') return { collectionId: 'inline-collection-0001' };
      return { ok: true };
    },
    onChange(run) { progress.push([run.lesson, run.section]); },
  });

  const run = runner.start({ ...args, mode: 'resume', resumeState: savedResumeState() });
  await run.promise;
  assert.ok(progress.some(([lesson, section]) => lesson === 'Lesson eight' && section === 'Section nine'));
  assert.equal(progress.some(([lesson]) => lesson === 'Other book lesson'), false);
  assert.equal(run.lesson, '');
  assert.equal(run.section, '');
  assert.equal(calls.find(call => call.type === 'BEGIN_COLLECTION').payload.mode, 'resume');
  assert.equal(calls.some(call => call.type === 'CLEAR_CAPTURE'), false);
  assert.equal(run.report.diagnostics.failure.reason, 'source_changed');
});

test('an inline watchdog reloads the current tab and stops before asking for a replacement tab', async () => {
  let reloading = false;
  const calls = [];
  const fixture = withCollectionTransitions(async (type, payload) => {
    if (type === 'GET_NAVIGATION') {
      if (reloading) throw Object.assign(new Error('Source loading.'), { code: 'source_loading' });
      return { navigation: bookNavigation };
    }
    if (type === 'BEGIN_COLLECTION') return { collectionId: 'inline-collection-0001' };
    if (type === 'NAVIGATE_SOURCE') reloading = true;
    return { ok: true };
  }, { sourceStatus: ({ transition }) => ({ remainingMs: transition.attempt === 1 ? 149000 : 88000 }) });
  const runner = createInlineCollectionRunner({
    request(_run, type, payload) {
      calls.push(type);
      return fixture(type, payload);
    },
  });

  const run = runner.start(args);
  await run.promise;
  assert.equal(run.status, 'error');
  assert.equal(run.report.diagnostics.failure.reason, 'source_unavailable');
  assert.equal(run.report.diagnostics.failure.stopCause, 'replacement_unsupported');
  assert.equal(run.report.diagnostics.firstFailure.reason, 'source_loading');
  assert.equal(calls.filter(type => type === 'RETRY_SOURCE_NAVIGATION').length, 1);
  assert.equal(calls.includes('REPLACE_SOURCE_TAB'), false);
  assert.equal(calls.at(-1), 'END_COLLECTION');
});

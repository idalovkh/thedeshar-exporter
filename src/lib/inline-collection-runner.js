import { journalCollectionCommand } from './journal-collection-command.js';
import { reportEnvironment } from './report-environment.js';
import { collectBook } from './collection.js';
import { appendCollectionDiagnostic, createCollectionDiagnostics, recordCollectionFailure } from './collection-diagnostics.js';
import { sourceBookKey } from './book-workspaces.js';

/** Run an existing checkpointed collection independently of the page displaying it. */
export function createInlineCollectionRunner({ request, onChange = () => {}, onFinish = () => {}, journal, extensionVersion }) {
  const runs = new Map();
  const current = run => runs.get(run.sourceTabId) === run;

  function changed(run) {
    if (!current(run)) return;
    try { onChange(run)?.catch?.(() => {}); }
    catch { /* Progress delivery does not own collection state. */ }
  }

  function updateLesson(run, navigation) {
    const key = sourceBookKey(navigation?.url);
    const lessonPage = navigation?.kind === 'lesson' && key && key === sourceBookKey(run.book.rootUrl);
    const active = lessonPage && Array.isArray(navigation.items)
      ? navigation.items.find(item => item?.active && ['section', 'homework'].includes(item.kind))
      : null;
    const lesson = lessonPage && typeof navigation.title === 'string' ? navigation.title.trim().slice(0, 500) : '';
    const section = typeof active?.title === 'string' ? active.title.trim().slice(0, 500) : '';
    if (run.lesson === lesson && run.section === section) return;
    run.lesson = lesson;
    run.section = section;
    changed(run);
  }

  function failedReport(run, error) {
    const previous = run.report;
    const status = run.controller.signal.aborted ? 'cancelled' : 'failed';
    const diagnostics = previous?.diagnostics ?? createCollectionDiagnostics(extensionVersion);
    const at = new Date().toISOString();
    const context = {
      ...run.diagnostic,
      at, status,
      stage: run.diagnostic?.stage ?? 'book',
      reason: status === 'cancelled' ? 'cancelled' : error?.code || 'operation_failed',
    };
    recordCollectionFailure(diagnostics, context);
    appendCollectionDiagnostic(diagnostics, context);
    run.diagnostic = diagnostics.events.at(-1);
    return {
      rootUrl: run.book.rootUrl, title: run.book.title, startedAt: run.startedAt,
      expected: [], visited: [], items: [], warnings: [],
      ...previous,
      failed: [...(previous?.failed ?? []), { url: context.url || run.book.rootUrl, error: error?.message || 'Не удалось завершить сбор.' }],
      status, finishedAt: at, diagnostics,
    };
  }

  async function runCollection(run, resumeState) {
    try {
      await journal?.begin({ runId: run.id, workspaceId: run.workspaceId, startedAt: run.startedAt,
        book: run.book, extensionVersion, ...reportEnvironment() });
      run.report = await collectBook({
        runId: run.id,
        mode: run.mode, reset: run.mode === 'new', resumeState,
        signal: run.controller.signal, extensionVersion,
        async request(type, payload) {
          const response = await journalCollectionCommand(journal, run, type, payload, async () => {
            if (type === 'REPLACE_SOURCE_TAB') {
              throw Object.assign(new Error('Не удалось восстановить загрузку в этой вкладке. Подтверждённые разделы сохранены.'), {
                code: 'source_unavailable', stopCause: 'replacement_unsupported',
              });
            }
            return request(run, type, {
              ...payload,
              ...(['BEGIN_COLLECTION', 'GET_NAVIGATION'].includes(type) ? { requestId: run.id } : {}),
            });
          });
          if (response?.navigation) updateLesson(run, response.navigation);
          if (type === 'BEGIN_COLLECTION' && typeof response?.collectionId === 'string' && response.collectionId) {
            run.collectionId = response.collectionId;
            if (!run.controller.signal.aborted) run.status = 'running';
            changed(run);
          }
          return response;
        },
        onProgress(report) { run.report = report; changed(run); },
        onDiagnostic(event) {
          run.diagnostic = event;
          if (journal) void journal.append(run.id, [event]).catch(() => {});
          changed(run);
        },
      });
    } catch (error) {
      // A rejected final checkpoint or END_COLLECTION is outside collectBook's catch.
      run.report = failedReport(run, error);
    }
    run.status = run.report.status === 'finished' ? 'finished' : run.report.status === 'cancelled' ? 'paused' : 'error';
    try {
      try {
        await journal?.finish(run.id, { status: run.report.status, finishedAt: run.report.finishedAt,
          stopCause: run.stopCause || run.report.diagnostics?.failure?.stopCause,
          failure: run.report.diagnostics?.failure, firstFailure: run.report.diagnostics?.firstFailure });
      } finally {
        if (current(run)) await onFinish(run);
      }
    } catch { /* Keep the last report available in this worker if diagnostic persistence fails. */ }
    finally {
      run.active = false;
      changed(run);
    }
    return run.report;
  }

  function start({ sourceTabId, workspaceId, book, mode = 'new', resumeState = null }) {
    if (runs.get(sourceTabId)?.active) throw Object.assign(new Error('В этой вкладке уже идёт сбор книги.'), { code: 'collection_locked' });
    const run = {
      id: crypto.randomUUID(), sourceTabId, workspaceId, book, mode, startedAt: new Date().toISOString(),
      controller: new AbortController(), active: true, status: 'starting', report: null, diagnostic: null, collectionId: null,
      lesson: '', section: '', commandNumber: 0,
    };
    runs.set(sourceTabId, run);
    run.promise = Promise.resolve().then(() => runCollection(run, resumeState));
    changed(run);
    return run;
  }

  function stop(sourceTabId, workspaceId, stopCause = 'user_stop') {
    const run = runs.get(sourceTabId);
    if (!run?.active || run.workspaceId !== workspaceId) return false;
    if (!run.stopCause) {
      run.stopCause = stopCause;
      if (journal) void journal.append(run.id, [{ stage: run.diagnostic?.stage || 'book',
        status: 'cancelled', stopTrigger: stopCause }]).catch(() => {});
    }
    run.controller.abort();
    changed(run);
    return true;
  }

  function forget(sourceTabId) {
    runs.get(sourceTabId)?.controller.abort();
    runs.delete(sourceTabId);
  }

  return { start, get: sourceTabId => runs.get(sourceTabId), stop, forget };
}

import { MAX_ARCHIVE_BYTES } from '../lib/archive.js';
import { writeZipFile } from '../lib/archive-stream.js';
import { archiveFilename } from '../lib/download-name.js';
import { omissionsReportText } from '../lib/omissions-report.js';
import { exportFileProblems } from '../lib/export-file-problems.js';
import { assertExportReady } from '../lib/export-readiness.js';
import { createExportResources } from '../lib/export-resources.js';
import { createExportSpool } from '../lib/export-spool.js';
import { assertAssetCapacity, replacePackageAssets } from '../lib/package.js';
import { storageFailureCause } from '../lib/export-diagnostic-context.js';
import { projectProblemEvent } from '../lib/problem-report.js';
import { isBuiltinSourceOrigin, sourceOrigin } from '../lib/source-origins.js';
import { mediaOrigins } from '../ui/assets.js';
import { downloadExportMedia } from '../ui/export-media.js';
import { prepareDiskExport } from '../ui/export-record-stream.js';

const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(id);
const invalidJob = () => ({ ok: false, code: 'invalid_export_job', error: 'Не удалось определить задачу скачивания.' });
const changed = () => Object.assign(new Error('Собранная книга изменилась. Повторите скачивание.'), { code: 'export_changed' });
const mediaPermissionNeeded = origins => Object.assign(new Error('Chrome не разрешил доступ к серверам медиафайлов.'), {
  code: 'permission_denied', origins,
});
const DIAGNOSTIC_BATCH_SIZE = 64;

function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => { cleanup(); reject(signal.reason); };
    const cleanup = () => signal.removeEventListener('abort', abort);
    promise.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}

function mediaProgress({ completed, total, active, encoding, missingFiles }) {
  const fraction = active.reduce((sum, item) => sum + (item.total ? Math.min(1, item.loaded / item.total) : 0), 0);
  return { stage: 'files', title: encoding && !active.length ? 'Подготовка изображений' : 'Файлы книги',
    count: total > 0 ? `${completed} из ${total}` : '', value: completed + fraction, max: total,
    detail: missingFiles ? `Недоступно файлов: ${missingFiles}` : '' };
}

/** Keep only the verified file alive until Chrome finishes consuming its Blob URL. */
export function createOffscreenArchiveJobs({ send, storage = globalThis.navigator?.storage,
  locks = globalThis.navigator?.locks } = {}) {
  const jobs = new Map();

  async function release(jobId) {
    const job = jobs.get(jobId);
    if (!job) return { ok: true };
    if (!job.url) {
      job.controller.abort();
      await job.cleaned;
      return { ok: true };
    }
    jobs.delete(jobId);
    URL.revokeObjectURL(job.url);
    await job.spool?.dispose();
    await job.cleaned;
    return { ok: true };
  }

  async function prepare(job, { jobId, summary, source }, origin) {
    const { controller } = job, { signal } = controller;
    const isSourceOrigin = value => sourceOrigin(value) === origin;
    const startedAt = performance.now();
    const sendJob = (type, payload) => Promise.resolve().then(() => send({ type, jobId, ...payload }));
    const pending = new Set();
    const notify = (type, payload) => {
      const sent = sendJob(type, payload).catch(() => {}).finally(() => pending.delete(sent));
      pending.add(sent);
    };
    const request = async (operation, payload = {}) => {
      signal.throwIfAborted();
      const response = await abortable(sendJob('OFFSCREEN_EXPORT_REQUEST', { operation, payload }), signal);
      if (!response?.ok) throw Object.assign(new Error(response?.error || 'Не удалось прочитать собранные материалы.'), { code: response?.code });
      return response;
    };
    let events = [], flushTimer, diagnosticSends = Promise.resolve();
    let nextBatchSequence = 0, pendingBatches = 0, unconfirmedEvents = 0;
    async function deliverBatch(batchSequence, batch) {
      for (let attempt = 0; attempt < 3; attempt++) {
        let timer;
        try {
          const ack = await Promise.race([
            sendJob('OFFSCREEN_EXPORT_DIAGNOSTIC', { batchSequence, events: batch }),
            new Promise(resolve => { timer = setTimeout(resolve, 3000); }),
          ]);
          if (ack?.ok && ack.batchSequence === batchSequence) return;
        } catch { /* Retrying the same sequence is safe after a lost receipt. */ }
        finally { clearTimeout(timer); }
      }
      unconfirmedEvents += batch.length;
    }
    const flushDiagnostics = () => {
      clearTimeout(flushTimer);
      flushTimer = undefined;
      if (!events.length) return;
      const batch = events;
      events = [];
      const sequence = ++nextBatchSequence;
      if (pendingBatches >= 16) { unconfirmedEvents += batch.length; return; }
      pendingBatches++;
      diagnosticSends = diagnosticSends.then(() => deliverBatch(sequence, batch)).finally(() => { pendingBatches--; });
    };
    const diagnose = event => {
      const projected = projectProblemEvent({ elapsedMs: Math.round(performance.now() - startedAt), ...event });
      if (!projected) return;
      events.push(projected);
      if (events.length >= DIAGNOSTIC_BATCH_SIZE) flushDiagnostics();
      else flushTimer ??= setTimeout(flushDiagnostics, 250);
    };
    let paintedAt = -Infinity, lastProgress;
    const progress = update => {
      if (signal.aborted) return;
      const now = performance.now();
      const transition = update.title !== lastProgress?.title;
      const completed = update.max > 0 && update.value === update.max && lastProgress?.value !== update.value;
      if (transition || completed || now - paintedAt >= 150) {
        paintedAt = now; lastProgress = update;
        notify('OFFSCREEN_EXPORT_PROGRESS', { progress: update });
      }
    };

    let inputSpool, outputSpool, resources, resourceFailure;
    let stage = 'hydrate', status, result, error;
    try {
      diagnose({ stage, status: 'started' });
      progress({ stage, title: 'Материалы книги' });
      resources = createExportResources({ signal, system: {
        memory: { getInfo: async () => (await request('GET_SYSTEM_MEMORY')).info },
        cpu: { getInfo: async () => (await request('GET_SYSTEM_CPU')).info },
      }, onPressure(failure) { resourceFailure = failure; controller.abort(); } });
      await resources.sample();
      inputSpool = await createExportSpool({ signal, storage, locks });
      const disk = await prepareDiskExport(summary, { send: request, spool: inputSpool, signal, source, isSourceOrigin,
        onProgress: ({ loaded, total }) => progress({ stage, title: 'Материалы книги', value: loaded, max: total,
          count: total > 0 ? `${loaded} из ${total}` : '' }) });
      assertExportReady(disk.state, isSourceOrigin);
      diagnose({ stage, status: 'finished' });
      stage = 'package';
      assertAssetCapacity(disk.assets);
      diagnose({ stage, status: 'finished' });
      const origins = mediaOrigins(disk.assets);
      const denied = new Set();
      const checkMediaPermissions = async () => {
        if (!origins.length) return;
        const { missing } = await request('CHECK_MEDIA_PERMISSIONS', { origins });
        if (missing.length) throw mediaPermissionNeeded(missing);
      };
      stage = 'permissions';
      diagnose({ stage, status: 'started' });
      await checkMediaPermissions();
      diagnose({ stage, status: 'ready' });
      stage = 'files';
      diagnose({ stage, status: 'started', totalFiles: disk.assets.length });
      const files = await downloadExportMedia(disk.assets, {
        signal, maxTotalBytes: MAX_ARCHIVE_BYTES, spool: inputSpool, resources,
        async hasPermission(origin) {
          const allowed = (await request('HAS_MEDIA_PERMISSION', { origin })).allowed === true;
          if (!allowed) denied.add(origin);
          return allowed;
        },
        onWait: () => progress({ stage, title: 'Подготовка файлов', detail: 'Ожидает подготовки файлов.' }),
        onCodecFailure: reason => diagnose({ stage, status: 'failed', reason: reason === 'timeout' ? 'webp_timeout' : 'webp_unavailable' }),
        onProgress: update => progress(mediaProgress(update)), onDiagnostic: diagnose,
      }, locks);
      if (denied.size) throw mediaPermissionNeeded([...denied]);
      const problems = exportFileProblems(files, disk.assets);
      // Access can also change after the per-origin check cached by the downloader.
      await checkMediaPermissions();
      const loaded = files.length - problems.length;
      diagnose({ stage, status: 'finished' });
      stage = 'zip';
      diagnose({ stage, status: 'started' });
      progress({ stage, title: 'Архив ZIP' });
      const { entries, manifest } = replacePackageAssets(disk.prepared, files);
      outputSpool = await createExportSpool({ signal, storage, locks });
      const destination = await outputSpool.fileHandle('archive.zip');
      const archive = await writeZipFile(entries, destination, { signal, manifest,
        onProgress: ({ loaded, total, verifying }) => progress({ stage, title: verifying ? 'Проверка ZIP' : 'Архив ZIP', value: loaded, max: total }) });
      if ((await request('GET_EXPORT_INFO')).revision !== disk.revision) throw changed();
      const file = await destination.getFile();
      signal.throwIfAborted();
      result = { filename: archiveFilename(disk.state), revision: disk.revision, bytes: archive.size,
        loaded, missing: problems.length,
        ...(problems.length ? { omissionsText: omissionsReportText(problems, files.length, isSourceOrigin) } : {}),
        originalImages: files.filter(asset => asset.originalImage).length, url: URL.createObjectURL(file) };
      job.url = result.url;
      job.spool = outputSpool;
      diagnose({ stage, status: 'finished' });
      status = 'ready';
    } catch (failure) {
      error = resourceFailure || failure;
      status = !resourceFailure && (signal.aborted || error?.name === 'AbortError') ? 'cancelled' :
        error?.code === 'permission_denied' && error.origins?.length ? 'permission' : 'failed';
      if (status !== 'permission') diagnose({ stage, status: status === 'cancelled' ? 'cancelled' : 'failed',
        storageCause: storageFailureCause(error), reason: status === 'cancelled' ? 'cancelled' : error?.code || 'export_error' });
    } finally {
      resources?.close();
      try {
        await inputSpool?.dispose();
        if (!job.url) {
          await outputSpool?.dispose();
          jobs.delete(jobId);
        }
      } finally {
        job.markCleaned();
      }
    }

    flushDiagnostics();
    await Promise.allSettled([diagnosticSends, ...pending]);
    const response = await sendJob('OFFSCREEN_EXPORT_DONE', { status, ...(unconfirmedEvents ? { unconfirmedEvents } : {}),
      ...(result ? { result } : status === 'permission' ? { origins: error.origins }
        : { code: error?.code, error: error?.message || 'Не удалось подготовить архив.' }),
    }).catch(() => null);
    if (result && !response?.ok && jobs.get(jobId) === job) await release(jobId);
  }

  function start(message) {
    const { jobId, summary, source } = message;
    if (!validId(jobId) || jobs.has(jobId) || !Number.isSafeInteger(summary?.exportRevision) || summary.exportRevision < 0) return invalidJob();
    const origin = sourceOrigin(summary.collection?.rootUrl);
    if (!origin || (source ? sourceOrigin(source.url) !== origin : !isBuiltinSourceOrigin(origin))) return invalidJob();
    const job = { controller: new AbortController() };
    job.cleaned = new Promise(resolve => { job.markCleaned = resolve; });
    jobs.set(jobId, job);
    void prepare(job, message, origin);
    return { ok: true };
  }

  function cancel(jobId) {
    const job = jobs.get(jobId);
    if (!job?.controller) return invalidJob();
    job.controller.abort();
    return { ok: true };
  }

  function report({ jobId, report, filename }) {
    if (!validId(jobId) || jobs.has(jobId) || typeof filename !== 'string') return invalidJob();
    const text = typeof report === 'string' && filename.endsWith('.txt');
    if (!text && (!report || typeof report !== 'object' || !filename.endsWith('.json'))) return invalidJob();
    const url = URL.createObjectURL(text ? new Blob([report], { type: 'text/plain;charset=utf-8' })
      : new Blob([JSON.stringify(report)], { type: 'application/json' }));
    jobs.set(jobId, { url });
    return { ok: true, url };
  }

  return { start, cancel, release, report, hasJob: jobId => jobs.has(jobId) };
}

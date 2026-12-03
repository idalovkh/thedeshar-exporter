import { sourceBookKey } from './book-workspaces.js';
import { exportDiagnosticContext } from './export-diagnostic-context.js';
import { MAX_ASSETS } from './package.js';
import { isSafeMediaUrl } from './security.js';

const prefix = 'book-download:';
const omissionsKey = (workspaceId, slot) => `book-omissions:${workspaceId}:${slot}`;
const busy = job => ['preparing', 'saving'].includes(job?.view.status);
const zipAccess = job => job?.zipAccess || job;
const invalid = () => new Error('Задача скачивания недоступна.');
const failure = 'Не удалось сохранить файл. Повторите скачивание.';
const permissionHint = 'На вкладке книги нажмите значок exporter рядом с адресной строкой и разрешите доступ к файлам. Затем нажмите «Скачать ZIP».';

function mediaPermissions(origins) {
  if (!Array.isArray(origins) || origins.length > MAX_ASSETS ||
    origins.some(origin => !isSafeMediaUrl(origin) || origin.slice(0, -2).includes('*') ||
      origin !== `${new URL(origin).origin}/*`)) throw invalid();
  return [...new Set(origins)];
}

export function createBookDownloads({ chrome, readPage, exportInfo, recordResult, reports, diagnosticReport, journal, reportEnvironment }) {
  const documentUrl = chrome.runtime.getURL('offscreen.html');
  const jobs = new Map();
  const session = chrome.storage.session;
  const save = job => session.set({ [prefix + job.workspaceId]: job });
  const restored = session.get(null).then(async all => {
    for (const [key, job] of Object.entries(all)) {
      if (key.startsWith(prefix) && job?.id) {
        jobs.set(job.workspaceId, job);
      }
    }
    if (journal) {
      try { await journal.recover({ kind: 'download', activeIds: [...jobs.values()].filter(busy).map(job => job.id) }); }
      catch { /* The session download can still be restored when durable storage is unavailable. */ }
    }
  });
  const hasDocument = async () => Boolean((await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [documentUrl],
  })).length);
  let lifecycle = Promise.resolve();
  function documentOperation(action) {
    const result = lifecycle.then(action);
    lifecycle = result.catch(() => {});
    return result;
  }
  async function openDocument() {
    await documentOperation(async () => {
      if (!await hasDocument()) await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['BLOBS', 'WORKERS'],
        justification: 'Подготовка и проверка файла для скачивания из панели книги.' });
    });
  }
  const message = async (job, type, fields = {}) => {
    const response = await chrome.runtime.sendMessage({ type, jobId: job.id, ...fields });
    if (!response?.ok) throw new Error(response?.error || failure);
    return response;
  };
  const find = id => [...jobs.values()].find(job => job.id === id);
  async function release(job) {
    await documentOperation(async () => {
      if (await hasDocument()) {
        try { await message(job, 'OFFSCREEN_EXPORT_RELEASE'); }
        finally {
          if (![...jobs.values()].some(busy)) await chrome.offscreen.closeDocument();
        }
      }
    });
    delete job.url;
    delete job.result;
    delete job.releasePending;
    if (jobs.get(job.workspaceId) === job) await save(job);
  }
  async function finish(job, status, detail = '', reason = 'export_error', extra = {}) {
    if (!busy(job)) return;
    const permission = status === 'permission';
    job.view = { status, title: permission ? 'Нужен доступ к файлам'
      : status === 'finished' ? (job.kind === 'zip' ? 'Архив сохранён' : 'Отчёт сохранён')
      : status === 'cancelled' ? 'Скачивание отменено' : 'Ошибка скачивания', detail };
    try {
      if (status === 'finished' && job.kind === 'zip') {
        try { await recordResult(job, job.result); }
        catch { job.view.detail = 'Файл сохранён. Не удалось обновить отметку о скачивании.'; }
        if (job.result.missing) {
          job.view.detail = [`Пропущено ${job.result.missing} из ${job.result.loaded + job.result.missing} файлов.`, job.view.detail].filter(Boolean).join(' ');
        }
      }
      if (job.diagnostic || job.journalId) {
        const event = permission ? { stage: 'permissions', status: 'failed', reason: 'permission_denied' }
          : { stage: 'export', status: status === 'error' ? 'failed' : status, ...(status === 'error' ? { reason } : {}) };
        Object.assign(event, exportDiagnosticContext({ ...extra, unconfirmedEvents: job.unconfirmedEvents }));
        let retained;
        try { retained = await append(job, [event]); }
        finally {
          if (job.journalId) await journal?.finish(job.journalId, {
            status: reason === 'interrupted' ? 'interrupted' : ['error', 'permission'].includes(status) ? 'failed' : status,
            ...(reason === 'interrupted' ? { stopCause: 'run_owner_missing' } : {}),
            downloadSummary: retained?.report?.downloadSummary,
          });
        }
      }
    } finally {
      job.releasePending = true;
      if (jobs.get(job.workspaceId) === job) await save(job);
      await release(job);
    }
  }
  async function append(job, events, batchSequence) {
    const [retained] = await Promise.all([
      job.diagnostic && reports.append(job.workspaceId, { ...job.diagnostic, ownerTabId: job.tabId, events, batchSequence }),
      job.journalId && journal?.append(job.journalId, events, { batchSequence }),
    ]);
    return retained;
  }
  async function recordSaveStep(job, saveStep) {
    if (!job.diagnostic && !job.journalId) return;
    try { await append(job, [{ stage: 'export', status: saveStep === 'requested' ? 'started' : 'waiting', saveStep }]); }
    catch { job.unconfirmedEvents = (job.unconfirmedEvents || 0) + 1; }
  }

  async function observe(job, item) {
    if (item.state === 'complete') await finish(job, 'finished');
    else if (item.state === 'interrupted') await finish(job, item.error === 'USER_CANCELED' ? 'cancelled' : 'error', item.error === 'USER_CANCELED' ? '' : failure, 'export_error', { interruptReason: item.error });
  }
  async function handoff(job, result) {
    if (!busy(job) || job.view.status === 'saving') return;
    if (!result?.url?.startsWith('blob:' + chrome.runtime.getURL('')) || !result.filename || /[\\/]/.test(result.filename)) throw invalid();
    job.url = result.url;
    job.result = { revision: result.revision, loaded: result.loaded, missing: result.missing, originalImages: result.originalImages };
    job.view = { status: 'saving', title: 'Сохранение файла', detail: 'Выберите место сохранения.' };
    if (job.kind === 'zip' && result.missing && result.omissionsText) {
      // Retain the previously saved report until Chrome confirms its replacement.
      await chrome.storage.local.set({ [omissionsKey(job.workspaceId, job.nextOmissionsSlot)]: result.omissionsText });
      if (!busy(job)) return;
      job.result.omissionsSlot = job.nextOmissionsSlot;
    }
    await save(job);
    await recordSaveStep(job, 'requested');
    if (!busy(job)) return;
    const id = await chrome.downloads.download({ url: result.url, filename: result.filename, saveAs: true });
    if (!busy(job)) {
      if (job.view.status === 'cancelled') await chrome.downloads.cancel(id).catch(() => {});
      return;
    }
    job.downloadId = id;
    await recordSaveStep(job, 'accepted');
    await save(job);
    const [item] = await chrome.downloads.search({ id });
    if (item) await observe(job, item);
  }
  function failed(job, error) {
    return finish(job, /cancel/i.test(error?.message || '') ? 'cancelled' : 'error', error?.message || failure);
  }
  const ready = restored.then(async () => {
    for (const job of jobs.values()) {
      if (job.releasePending) { await release(job).catch(() => {}); continue; }
      if (!busy(job)) continue;
      if (job.view.status === 'saving') {
        const [item] = await chrome.downloads.search(job.downloadId ? { id: job.downloadId } : { url: job.url });
        if (item) { job.downloadId = item.id; await observe(job, item); continue; }
      } else if (await hasDocument()) {
        const probe = await message(job, 'OFFSCREEN_EXPORT_HAS_JOB').catch(() => null);
        if (probe?.exists) continue;
      }
      await finish(job, 'error', 'Подготовка прервана. Повторите скачивание.', 'interrupted');
    }
  });
  chrome.downloads?.onChanged?.addListener(delta => {
    if (!delta.state?.current) return;
    void ready.then(async () => {
      const job = [...jobs.values()].find(candidate => busy(candidate) && candidate.downloadId === delta.id);
      if (job) {
        const [item] = await chrome.downloads.search({ id: delta.id });
        if (item) await observe(job, item);
      }
    }).catch(() => {});
  });

  async function start(kind, workspace, retained, reportContext) {
    await ready;
    const previous = jobs.get(workspace.workspaceId);
    if (busy(previous)) throw invalid();
    const job = { id: crypto.randomUUID(), workspaceId: workspace.workspaceId, storageId: workspace.storageId,
      tabId: workspace.sourceTabId, bookKey: workspace.bookKey, kind, view: { status: 'preparing', title: 'Подготовка файла' } };
    if (kind === 'zip') job.nextOmissionsSlot = retained.downloadResult?.omissionsSlot === 1 ? 2 : 1;
    const access = zipAccess(previous);
    if (kind !== 'zip' && access?.view.status === 'permission' && previous.bookKey === job.bookKey) {
      job.zipAccess = { origins: access.origins, view: access.view };
    }
    jobs.set(job.workspaceId, job);
    try {
      await save(job);
      if (kind === 'omissions' || kind === 'report') {
        await openDocument();
        let report, filename;
        const date = new Date().toISOString().replace(/[:.]/g, '-');
        if (kind === 'omissions') {
          const slot = retained.downloadResult?.omissionsSlot;
          if (slot !== 1 && slot !== 2) throw invalid();
          const key = omissionsKey(workspace.workspaceId, slot);
          report = (await chrome.storage.local.get(key))[key];
          if (typeof report !== 'string' || !report) throw new Error('Список пропусков недоступен. Повторите скачивание книги.');
          filename = 'exporter-skipped-files-' + date + '.txt';
        } else {
          report = await diagnosticReport(workspace, retained, reportContext);
          filename = 'exporter-problem-report-' + date + '.json';
        }
        const { url } = await message(job, 'OFFSCREEN_REPORT_START', { report, filename });
        void handoff(job, { url, filename }).catch(error => failed(job, error));
      } else {
        const { collection, dropped, warnings, exportRevision } = retained;
        const book = { title: collection.title, rootUrl: collection.rootUrl };
        const environment = await reportEnvironment?.() || {};
        if (journal) {
          await journal.begin({ ...environment, runId: job.id, workspaceId: job.workspaceId, kind: 'download',
            parentRunId: collection.runId, book, extensionVersion: chrome.runtime.getManifest().version });
          job.journalId = job.id;
        }
        const diagnostic = await reports.begin(job.workspaceId, { ...environment, kind: 'download', ownerTabId: job.tabId, book,
          collectionDiagnostics: collection.diagnostics, extensionVersion: chrome.runtime.getManifest().version });
        job.diagnostic = { reportId: diagnostic.reportId, attemptId: diagnostic.attemptId };
        await save(job);
        await openDocument();
        const { diagnostics, resume, ...outline } = collection;
        await message(job, 'OFFSCREEN_EXPORT_START', { summary: { collection: outline, dropped, warnings, exportRevision: exportRevision || 0 },
          source: { platform: 'ProgressMe', title: book.title, url: book.rootUrl } });
      }
    } catch (error) { await failed(job, error); }
  }
  function toolbarPermission(tab) {
    const bookKey = sourceBookKey(tab.url);
    const job = [...jobs.values()].find(item => item.tabId === tab.id && item.bookKey === bookKey && zipAccess(item)?.view.status === 'permission');
    if (!job) return null;
    const { origins } = zipAccess(job);
    async function update(granted, detail) {
      const current = jobs.get(job.workspaceId);
      const access = zipAccess(current);
      if (access?.origins !== origins) return;
      if (granted) {
        delete access.origins;
        access.view = { status: 'ready', detail: 'Нажмите «Скачать ZIP».' };
      } else access.view.detail = detail;
      await save(current);
    }
    return chrome.permissions.request({ origins }).then(
      granted => update(granted, 'Браузер не предоставил доступ. Нажмите значок экспортёра, чтобы повторить запрос.'),
      () => update(false, 'Нажмите значок расширения ещё раз, чтобы открыть запрос доступа.'));
  }
  async function restoreToolbarPermission(tab) {
    await restored;
    const request = toolbarPermission(tab);
    if (!request) return false;
    await request;
    return true;
  }
  async function cancel(workspaceId) {
    await ready;
    const job = jobs.get(workspaceId);
    if (!busy(job)) return;
    if (job.downloadId) await chrome.downloads.cancel(job.downloadId).catch(() => {});
    else await message(job, 'OFFSCREEN_EXPORT_CANCEL').catch(() => {});
    await finish(job, 'cancelled');
  }
  async function clear(workspaceId) {
    await ready;
    const job = jobs.get(workspaceId);
    if (busy(job)) throw invalid();
    if (!job) return;
    jobs.delete(workspaceId);
    await session.remove(prefix + workspaceId);
  }
  async function receive(m, sender) {
    if (sender.id !== chrome.runtime.id || sender.tab || sender.url !== documentUrl) throw invalid();
    await ready;
    const job = find(m.jobId);
    if (!busy(job)) throw invalid();
    if (m.type === 'OFFSCREEN_EXPORT_PROGRESS') {
      if (job.view.status === 'preparing') job.view = { ...m.progress, status: 'preparing' };
    } else if (m.type === 'OFFSCREEN_EXPORT_DIAGNOSTIC') {
      if (!Array.isArray(m.events) || !m.events.length || m.events.length > 64) throw invalid();
      if (m.batchSequence !== undefined && (!Number.isSafeInteger(m.batchSequence) || m.batchSequence < 1)) throw invalid();
      await append(job, m.events, m.batchSequence);
      return { ok: true, batchSequence: m.batchSequence };
    } else if (m.type === 'OFFSCREEN_EXPORT_DONE') {
      if (exportDiagnosticContext(m).unconfirmedEvents) job.unconfirmedEvents = m.unconfirmedEvents;
      if (m.status === 'ready') void handoff(job, m.result).catch(error => failed(job, error));
      else if (m.status === 'permission') {
        const origins = mediaPermissions(m.origins);
        if (job.kind !== 'zip' || !origins.length) throw invalid();
        job.origins = origins;
        await finish(job, 'permission', permissionHint);
      } else await finish(job, m.status === 'cancelled' ? 'cancelled' : 'error', m.error, m.code);
    } else if (m.type === 'OFFSCREEN_EXPORT_REQUEST') {
      switch (m.operation) {
        case 'GET_EXPORT_INFO': return { ok: true, ...await exportInfo(job.storageId) };
        case 'GET_EXPORT_RECORDS': return { ok: true, ...await readPage(job.storageId, m.payload) };
        case 'CHECK_MEDIA_PERMISSIONS': {
          const origins = mediaPermissions(m.payload?.origins);
          const missing = [];
          if (origins.length && !await chrome.permissions.contains({ origins })) {
            for (let offset = 0; offset < origins.length; offset += 32) {
              const batch = origins.slice(offset, offset + 32);
              const allowed = await Promise.all(batch.map(origin => chrome.permissions.contains({ origins: [origin] })));
              missing.push(...batch.filter((_, index) => !allowed[index]));
            }
          }
          return { ok: true, missing };
        }
        case 'HAS_MEDIA_PERMISSION':
          return { ok: true, allowed: await chrome.permissions.contains({ origins: mediaPermissions([m.payload?.origin]) }) };
        case 'GET_SYSTEM_MEMORY': return { ok: true, info: await chrome.system.memory.getInfo() };
        case 'GET_SYSTEM_CPU': return { ok: true, info: await chrome.system.cpu.getInfo() };
        default: throw invalid();
      }
    } else throw invalid();
    return { ok: true };
  }
  async function status(id, sourceTabId) {
    await ready;
    const job = jobs.get(id);
    if (zipAccess(job)?.view.status === 'permission' && Number.isInteger(sourceTabId) && job.tabId !== sourceTabId) {
      job.tabId = sourceTabId;
      await save(job);
    }
    if (job?.zipAccess && !busy(job)) {
      const { view } = job.zipAccess;
      return { ...view, detail: [job.view.title + '.', job.view.detail, view.detail].filter(Boolean).join(' ') };
    }
    return job?.view;
  }
  return { start, toolbarPermission, restoreToolbarPermission, cancel, clear, receive, status };
}

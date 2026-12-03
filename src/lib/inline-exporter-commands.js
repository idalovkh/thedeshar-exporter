import { sourceBookKey } from './book-workspaces.js';
import { collectionResumeInfo } from './collection-resume.js';
import { exportReadiness } from './export-readiness.js';
import { navigationBlockMessage } from './navigation-block-reasons.js';
import { collectionFailureNotice, collectionLoadingDetail } from '../ui/source-status-view.js';

const commands = new Set(['INLINE_EXPORT_READY', 'INLINE_EXPORT_STATUS', 'INLINE_EXPORT_START', 'INLINE_EXPORT_STOP', 'INLINE_EXPORT_OPEN', 'INLINE_EXPORT_CANCEL_DOWNLOAD']);
const bindingKey = tabId => `inline-exporter:${tabId}`;
const hidden = () => ({ ok: true, visible: false });
const stale = () => Object.assign(new Error('Откройте панель заново из вкладки нужной книги.'), { code: 'source_changed' });
const readOnly = new Set(['INLINE_EXPORT_READY', 'INLINE_EXPORT_STATUS']);
const isContents = url => /\/materials\/book\/\d+\/content\/?$/.test(new URL(url).pathname);

export const isInlineExporterCommand = type => commands.has(type);

export function createInlineExporterCommands({ chrome, isSource, navigationUrl, source, readWorkspace, readExportState, catalogue,
  runner, activeLease, problemReports, journal, downloads, sendSource, enqueue }) {
  const session = chrome.storage.session;
  const readBinding = async tabId => (await session.get(bindingKey(tabId)))[bindingKey(tabId)];
  const clear = tabId => session.remove(bindingKey(tabId));
  const readiness = new WeakMap();

  async function verifyDocument(sender) {
    if (!isSource(sender) || !sender.documentId || (sender.documentLifecycle && sender.documentLifecycle !== 'active')) throw stale();
    const tabId = sender.tab.id;
    const frame = await chrome.webNavigation?.getFrame?.({ tabId, frameId: 0 });
    if (frame?.documentId !== sender.documentId || frame.errorOccurred || frame.documentLifecycle && frame.documentLifecycle !== 'active') throw stale();
    const current = await source(tabId);
    const url = navigationUrl(current.url);
    if (!url || url !== navigationUrl(frame.url) || new URL(url).origin !== new URL(sender.url).origin) throw stale();
    return { tabId, url, bookKey: sourceBookKey(url) };
  }

  async function presentation(tabId, url, workspace, observed) {
    const download = await downloads.status(workspace.workspaceId, tabId);
    const downloading = ['preparing', 'saving'].includes(download?.status);
    const lease = await activeLease(tabId);
    const retained = await readExportState(workspace.storageId);
    const run = runner.get(tabId);
    const belongs = run?.workspaceId === workspace.workspaceId;
    const active = Boolean(lease || run?.active);
    const inlineFailedBeforeCheckpoint = belongs && run.report?.status === 'failed' && !run.collectionId;
    const report = (belongs && run.active && run.report) ||
      (!lease && inlineFailedBeforeCheckpoint && run.report) || retained.collection;
    const lessons = (report?.items || []).filter(item => item.kind === 'lesson');
    const lesson = lessons.find(item => item.status === 'running');
    const section = (report?.items || []).find(item => item.kind !== 'lesson' && item.status === 'running');
    let detail = belongs && run.active ? collectionLoadingDetail(run.diagnostic) : '';
    let nav;
    let blocked = false;
    if (!active && !downloading) {
      try {
        const reply = await sendSource(tabId, { type: 'MATERIAL_NAVIGATION' });
        if (!reply?.ok || navigationUrl(reply.navigation?.url) !== url) {
          blocked = true;
          detail = reply?.code === 'source_loading' ? 'Ожидаем загрузки страницы книги.' : 'Не удалось прочитать страницу книги.';
        } else {
          nav = reply.navigation;
          if (observed) observed.navigation = nav;
          blocked = nav.blocked === true;
          if (blocked) detail = navigationBlockMessage(nav.blockedReasonCode) || 'Проверьте список уроков и разделов.';
        }
      } catch {
        blocked = true;
        detail = 'Обновите страницу книги, чтобы восстановить связь.';
      }
    }
    if (!readiness.has(retained)) readiness.set(retained, exportReadiness(retained).allowed);
    const canExport = !active && !downloading && readiness.get(retained);
    const incident = (await journal.list().catch(() => [])).find(entry => entry.workspaceId === workspace.workspaceId);
    const storedReport = !active && await problemReports.get(workspace.workspaceId).catch(() => null);
    const failed = report?.status === 'failed' || (incident ? incident.status === 'failed' : storedReport?.report?.status === 'failed');
    if (!detail && failed && !canExport) detail = collectionFailureNotice(report);
    const summary = storedReport?.report?.downloadSummary;
    const hasReport = !active && (incident?.status === 'interrupted' || incident?.status === 'cancelled' || failed || nav?.blocked || Boolean(summary?.failed || summary?.skipped || summary?.unavailable));
    const resumable = !active && !downloading && !blocked && !retained.dropped && retained.collection?.status !== 'finished' &&
      report?.diagnostics?.failure?.reason !== 'resume_structure_changed' && collectionResumeInfo(retained).available;
    const canStart = !active && !downloading && !blocked && isContents(url);
    if (!detail && !active && !canExport && !canStart && !resumable) detail = 'Откройте содержание книги, чтобы начать сбор.';
    return {
      workspaceId: workspace.workspaceId,
      title: (nav?.kind === 'book' && nav.title) || report?.title || workspace.book?.title || `Учебник ${workspace.bookKey.split('/').at(-1)}`,
      status: active ? (belongs && run.active && run.status === 'starting' ? 'starting' : 'running')
        : canExport ? 'finished' : failed || blocked ? 'error' : resumable || report?.status === 'cancelled' ? 'paused' : 'ready',
      hasOmissions: canExport && retained.downloadResult?.omissionsRevision === retained.exportRevision &&
        [1, 2].includes(retained.downloadResult?.omissionsSlot),
      canStart,
      canResume: Boolean(resumable),
      canStop: Boolean(belongs && run.active),
      ...(belongs && run.active ? { runId: run.id } : {}),
      canExport, hasDiagnostics: Boolean(incident) || active || downloading, hasReport: !downloading && Boolean(hasReport), download,
      requiresConfirmation: Boolean(retained.snapshots?.length || retained.captures?.length),
      completedLessons: lessons.filter(item => item.status === 'visited').length,
      totalLessons: lessons.length,
      lesson: (belongs && run.active && run.lesson) || lesson?.title || '',
      section: (belongs && run.active && run.section) || section?.title || '',
      detail,
    };
  }

  async function activate(tabId, workspace) {
    if (!chrome.webNavigation?.getFrame || workspace.sourceTabId !== tabId) return false;
    const current = await source(tabId);
    if (!navigationUrl(current.url) || sourceBookKey(current.url) !== workspace.bookKey) return false;
    if (Number.isInteger(workspace.storageId)) {
      // Legacy captures used the original source tab as their storage key.
      await problemReports.adopt(workspace.storageId, workspace.workspaceId, workspace.bookKey).catch(() => {});
    }
    await session.set({ [bindingKey(tabId)]: { workspaceId: workspace.workspaceId, bookKey: workspace.bookKey } });
    try {
      const response = await sendSource(tabId, { type: 'INLINE_EXPORT_TOGGLE' });
      if (response?.ok && response.visible === true) return true;
    } catch { /* The toolbar shows the reload instruction when the receiver is unavailable. */ }
    await clear(tabId);
    return false;
  }

  async function handle(message, sender) {
    const senderTabId = sender?.tab?.id;
    if (!isSource(sender)) throw stale();
    const stopping = message.type === 'INLINE_EXPORT_STOP' ? runner.get(senderTabId) : null;
    // Opening/observing a page without a binding does not create a workspace.
    if (!await readBinding(senderTabId) && readOnly.has(message.type)) return hidden();
    const initial = await verifyDocument(sender);
    if (message.type === 'INLINE_EXPORT_STOP') {
      const binding = await readBinding(initial.tabId);
      const workspace = binding?.bookKey === initial.bookKey ? await catalogue.get(binding.workspaceId) : null;
      if (!workspace || workspace.workspaceId !== message.workspaceId || workspace.sourceTabId !== initial.tabId ||
          workspace.bookKey !== initial.bookKey || !stopping || message.runId !== stopping.id || runner.get(initial.tabId) !== stopping) throw stale();
      const latest = await verifyDocument(sender);
      if (latest.url !== initial.url || runner.get(initial.tabId) !== stopping ||
          !runner.stop(initial.tabId, workspace.workspaceId)) throw stale();
      return { ok: true, visible: true };
    }
    if (message.type === 'INLINE_EXPORT_OPEN' && message.purpose === 'diagnostics') {
      const binding = await readBinding(initial.tabId);
      if (!binding || binding.bookKey !== initial.bookKey || message.workspaceId !== binding.workspaceId) throw stale();
      const incident = (await journal.list()).find(entry => entry.workspaceId === binding.workspaceId);
      if (!incident) throw stale();
      await chrome.tabs.create({ url: chrome.runtime.getURL('src/ui/diagnostics.html') + '#' + encodeURIComponent(incident.runId) });
      return { ok: true, visible: true };
    }
    return enqueue(initial.tabId, async () => {
      const { tabId, url, bookKey } = await verifyDocument(sender);
      const binding = await readBinding(tabId);
      const workspace = binding?.bookKey === bookKey ? await catalogue.get(binding.workspaceId) : null;
      if (!workspace || workspace.bookKey !== bookKey || workspace.sourceTabId !== tabId) {
        if (readOnly.has(message.type)) return hidden();
        throw stale();
      }
      if (!readOnly.has(message.type) && message.workspaceId !== workspace.workspaceId) throw stale();
      if (message.type === 'INLINE_EXPORT_CANCEL_DOWNLOAD') {
        await downloads.cancel(workspace.workspaceId);
        return { ok: true, visible: true, state: await presentation(tabId, url, workspace) };
      }
      const observed = {};
      const state = await presentation(tabId, url, workspace, observed);
      if (readOnly.has(message.type)) return { ok: true, visible: true, state };
      const latest = await verifyDocument(sender);
      if (latest.url !== url) throw stale();
      if (message.type === 'INLINE_EXPORT_START') {
        const resume = message.mode === 'resume';
        if (resume ? !state.canResume : message.mode !== 'new' || !state.canStart) throw stale();
        if (!resume && state.requiresConfirmation && message.confirmReset !== true) {
          throw Object.assign(new Error('Подтвердите замену ранее собранной копии.'), { code: 'confirmation_required' });
        }
        const retained = resume ? await readWorkspace(workspace.storageId) : null;
        await downloads.clear(workspace.workspaceId);
        const run = runner.start({ sourceTabId: tabId, workspaceId: workspace.workspaceId, mode: message.mode,
          book: { title: state.title, rootUrl: resume ? retained.collection.rootUrl : url },
          resumeState: resume ? { collection: retained.collection, snapshots: retained.snapshots, dropped: retained.dropped } : null });
        return { ok: true, visible: true, state: { ...state, status: run.status, canStart: false, canResume: false,
          canStop: true, runId: run.id, canExport: false, hasDiagnostics: true, hasReport: false, detail: '' } };
      }
      if (message.type === 'INLINE_EXPORT_OPEN' &&
          (message.purpose === 'zip' && state.canExport || message.purpose === 'report' && state.hasReport ||
           message.purpose === 'omissions' && state.hasOmissions)) {
        await downloads.start(message.purpose, workspace, await readExportState(workspace.storageId), observed.navigation);
        return { ok: true, visible: true, state: await presentation(tabId, url, workspace) };
      }
      throw stale();
    });
  }

  return { activate, clear, handle };
}

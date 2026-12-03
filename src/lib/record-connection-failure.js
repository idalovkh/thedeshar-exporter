import { diagnosticPageUrl } from './navigation-diagnostics.js';
import { reportEnvironment } from './report-environment.js';

export async function recordConnectionFailure(journal, tab, startedAt, code, extensionVersion) {
  const url = diagnosticPageUrl(tab.url);
  // Failure to mount the panel must still be diagnosable. Only supported
  // book routes may associate a persisted record with browsing activity.
  if (!url) return;
  const runId = crypto.randomUUID();
  await journal.begin({ runId, workspaceId: runId, kind: 'connection', startedAt, extensionVersion,
    book: { rootUrl: url }, ...reportEnvironment() });
  const reason = ['permission_denied', 'source_disconnected', 'source_closed', 'source_changed', 'source_unsupported'].includes(code)
    ? code : 'connection_error';
  await journal.append(runId, [{ at: startedAt, stage: 'connection', status: 'started', url },
    { stage: 'connection', status: 'failed', reason, url }]);
  await journal.finish(runId, { status: 'failed' });
}

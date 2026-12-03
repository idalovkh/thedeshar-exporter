import { storageFailureCause } from './export-diagnostic-context.js';
import { diagnosticPageUrl } from './navigation-diagnostics.js';

// Read-only status polling is summarized by the collector's observed state changes.
export async function journalCollectionCommand(journal, run, command, payload, execute) {
  if (!journal || command === 'GET_SOURCE_STATUS' || command === 'GET_NAVIGATION' && payload?.transitionId) return execute();
  const stage = run.diagnostic?.stage || 'book';
  const info = { stage, command, commandNumber: ++run.commandNumber,
    attempt: run.diagnostic?.attempt, guardedUrl: diagnosticPageUrl(payload?.expectedUrl),
    operationId: payload?.commandId,
    expectedUrl: command === 'NAVIGATE_SOURCE' ? diagnosticPageUrl(payload?.url) : undefined };
  await journal.append(run.id, [{ ...info, commandPhase: 'sent', status: 'started' }]);
  try {
    const response = await execute();
    await journal.append(run.id, [{ ...info, commandPhase: 'acknowledged', status: 'ready',
      observedUrl: diagnosticPageUrl(response?.navigation?.url) }]);
    return response;
  } catch (error) {
    await journal.append(run.id, [{ ...info, commandPhase: 'rejected', status: 'failed',
      reason: error.code || 'operation_failed', storageCause: storageFailureCause(error), navigation: error.navigation, networkError: error.networkError }]);
    throw error;
  }
}

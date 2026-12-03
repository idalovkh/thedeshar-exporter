import { diagnosticPageUrl } from './navigation-diagnostics.js';

const commands = new Set(['OPEN_MATERIAL_ITEM', 'OPEN_CONFIRMED_LESSON', 'NAVIGATE_SOURCE', 'PREPARE_BOOK',
  'RETRY_DEFINITION_REQUEST', 'RETRY_SOURCE_NAVIGATION', 'REPLACE_SOURCE_TAB', 'GET_SOURCE_STATUS']);
const outcomes = new Set(['requested', 'acknowledged', 'clicked', 'delivery_uncertain', 'grant_resumed', 'rejected',
  'prepared', 'observed', 'skipped', 'reload', 'replace']);
const causes = new Set(['replacement_unsupported', 'target_unconfirmed', 'recovery_deadline', 'protocol_unverified']);
const id = value => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;

export function collectionOperationDiagnostic(value) {
  const result = {};
  const action = value?.navigationAction;
  if (action && commands.has(action.command) && outcomes.has(action.outcome)) {
    const clean = { command: action.command, outcome: action.outcome };
    for (const key of ['commandId', 'transitionId']) if (id(action[key])) clean[key] = action[key];
    for (const key of ['sourceUrl', 'targetUrl', 'observedUrl']) {
      const url = diagnosticPageUrl(action[key]);
      if (url) clean[key] = url;
    }
    if (['lesson', 'section', 'homework', 'book'].includes(action.targetKind)) clean.targetKind = action.targetKind;
    if (typeof action.targetId === 'string' && /^(?:\d{1,32}|for-homework)$/.test(action.targetId)) clean.targetId = action.targetId;
    for (const key of ['itemIndex', 'groupsClicked']) if (count(action[key]) && action[key] <= 1000) clean[key] = action[key];
    result.navigationAction = clean;
  }
  const groups = value?.groupState;
  if (count(groups?.total) && groups.total <= 1000 && count(groups.closed) && groups.closed <= groups.total) {
    result.groupState = { total: groups.total, closed: groups.closed };
  }
  if (count(value?.transitionElapsedMs)) result.transitionElapsedMs = value.transitionElapsedMs;
  for (const key of ['matched', 'pageReady']) if (typeof value?.[key] === 'boolean') result[key] = value[key];
  if (value?.unrecognizedReason === true) result.unrecognizedReason = true;
  if (causes.has(value?.stopCause)) result.stopCause = value.stopCause;
  return result;
}

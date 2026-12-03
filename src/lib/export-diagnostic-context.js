// These values can cross from a page or the browser. Project only known telemetry.
const interrupts = new Set([
  'FILE_FAILED', 'FILE_ACCESS_DENIED', 'FILE_NO_SPACE', 'FILE_NAME_TOO_LONG', 'FILE_TOO_LARGE',
  'FILE_VIRUS_INFECTED', 'FILE_TRANSIENT_ERROR', 'FILE_BLOCKED', 'FILE_SECURITY_CHECK_FAILED',
  'FILE_TOO_SHORT', 'FILE_HASH_MISMATCH', 'FILE_SAME_AS_SOURCE', 'NETWORK_FAILED',
  'NETWORK_TIMEOUT', 'NETWORK_DISCONNECTED', 'NETWORK_SERVER_DOWN', 'NETWORK_INVALID_REQUEST',
  'SERVER_FAILED', 'SERVER_NO_RANGE', 'SERVER_BAD_CONTENT', 'SERVER_UNAUTHORIZED',
  'SERVER_CERT_PROBLEM', 'SERVER_FORBIDDEN', 'SERVER_UNREACHABLE', 'SERVER_CONTENT_LENGTH_MISMATCH',
  'SERVER_CROSS_ORIGIN_REDIRECT', 'USER_CANCELED', 'USER_SHUTDOWN', 'CRASH',
]);
const storageNames = new Set(['QuotaExceededError', 'NotAllowedError', 'NotFoundError', 'NotReadableError',
  'SecurityError', 'InvalidStateError', 'NoModificationAllowedError', 'InvalidModificationError',
  'TypeMismatchError', 'UnknownError']);
const operations = ['book', 'lesson', 'exercises', 'material'];
const counters = ['requested', 'received', 'recognized', 'rejected', 'disconnected', 'networkFailed',
  'httpFailed', 'streamFailed', 'unrecognized', 'sent', 'acknowledged', 'deliveryFailed', 'confirmed'];

export function storageFailureCause(error) {
  let cause = error;
  for (let depth = 0; cause && depth < 4; depth++, cause = cause.cause) {
    if (storageNames.has(cause.name)) return cause.name;
  }
}

export function exportDiagnosticContext(value) {
  const result = {};
  if (['requested', 'accepted'].includes(value?.saveStep)) result.saveStep = value.saveStep;
  if (interrupts.has(value?.interruptReason)) result.interruptReason = value.interruptReason;
  if (storageNames.has(value?.storageCause)) result.storageCause = value.storageCause;
  if (Number.isSafeInteger(value?.unconfirmedEvents) && value.unconfirmedEvents > 0) result.unconfirmedEvents = value.unconfirmedEvents;
  if (value?.capturePipeline) {
    const pipeline = {};
    for (const operation of operations) {
      const input = value.capturePipeline[operation];
      if (!input) continue;
      const row = {};
      for (const counter of counters) {
        if (Number.isInteger(input[counter]) && input[counter] > 0 && input[counter] <= 65535) row[counter] = input[counter];
      }
      if (Number.isInteger(input.lastFailedHttpStatus) && input.lastFailedHttpStatus >= 400 && input.lastFailedHttpStatus <= 599) {
        row.lastFailedHttpStatus = input.lastFailedHttpStatus;
      }
      if (Object.keys(row).length) pipeline[operation] = row;
    }
    if (Object.keys(pipeline).length) result.capturePipeline = pipeline;
  }
  return result;
}

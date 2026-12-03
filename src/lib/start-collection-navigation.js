const TRANSIENT = new Set(['source_timeout', 'source_disconnected', 'source_loading', 'source_network_error']);

/** A source can refuse a guarded command before the worker grants a transition. */
export async function startCollectionNavigation({ transition, request, type, payload, pollMs, onAction = () => {} }) {
  const commandId = crypto.randomUUID();
  let send = true;
  const action = (outcome, extra = {}) => onAction({ command: type, commandId, outcome, ...extra });
  for (;;) {
    if (send) {
      try {
        action('requested');
        const response = await transition.run(() => request(type, {
          ...payload, commandId, sourceTimeoutMs: Math.min(10_000, transition.remaining()),
        }));
        transition.accept(response.transition);
        action(response.clicked ? 'clicked' : 'acknowledged', { transitionId: response.transition.id,
          ...(response.kind && { targetKind: response.kind }), ...(response.sourceId && { targetId: response.sourceId }),
          ...(response.itemIndex && { itemIndex: response.itemIndex }) });
        return response;
      } catch (error) {
        action(TRANSIENT.has(error.code) ? 'delivery_uncertain' : 'rejected');
        if (!TRANSIENT.has(error.code)) throw error;
      }
    }
    const status = await transition.status(commandId);
    if (status.transitionId && status.commandId === commandId) {
      action('grant_resumed', { transitionId: status.transitionId });
      transition.accept({ id: status.transitionId, deadlineAt: status.deadlineAt,
        attempt: status.attempt, maxAttempts: status.maxAttempts });
      return { transition: status };
    }
    // No grant means there is nothing to resume or reload yet. Wait until the
    // source is available, then resend the original document/visit-guarded command.
    // Keep the same local transition so this handshake cannot renew its deadline.
    await transition.pause(pollMs);
    send = status.state === 'same_book';
  }
}

// A bound primary session is a coordinator, not a serial worker. Keep the
// v0.30.1 delivery rule: when the installed host queues a human follow-up for
// the next turn, move that same, already-accepted message to the next step.
// The live driver claims next-step before next-turn at its next step boundary.
//
// Safety invariant: never cancel the primary automatically. The installed
// dsh-agent-loop only latches a wake for a still-running, aborted driver; the
// post-abort steer path depends on that abort converging and on the latch being
// replayed after convergence. That is a host-owned lifecycle transition, not a
// safe side effect of delivering a message. If cancel throws, misses its latch,
// or the aborted activity cannot settle, the main session can remain stopped
// with the new words parked. Delivery here never calls cancel and never needs a
// new wake: the current live driver consumes next-step at the next boundary.
// Keep arrival order, preserve the original object, and never edit or clone it.
//
// The host's own steer-queued-item command uses the same public primitives:
// inbox.remove(id) followed by agent.steer(message). Remember attempted message
// objects because steer synchronously emits another inbox/inserted event, and a
// failed steer may restore the message with followup() or inbox.append().
const attempted = new WeakSet();
const RECEIPT_TTL_MS = 90_000;
// "preempted" belonged to the withdrawn automatic-cancel path. Never emit it.
const RECEIPT_DELIVERIES = new Set(['stepped', 'queued']);

/**
 * Small, session-scoped projection for the plugin's own visible receipt. It is
 * intentionally not a chat message and never claims that the model has read or
 * answered the input. Receipts expire so a completed exchange leaves no stale
 * "in progress" banner behind.
 */
export function createPrimaryReceipts({ ttlMs = RECEIPT_TTL_MS, now = Date.now } = {}) {
  const latestBySession = new Map();
  return {
    record(sessionId, { messageId, delivery } = {}) {
      if (typeof sessionId !== 'string' || !sessionId || !RECEIPT_DELIVERIES.has(delivery)) return null;
      const at = now();
      const receipt = {
        messageId: typeof messageId === 'string' ? messageId : '',
        delivery,
        at,
        expiresAt: at + ttlMs,
      };
      latestBySession.delete(sessionId);
      latestBySession.set(sessionId, receipt);
      while (latestBySession.size > 64) latestBySession.delete(latestBySession.keys().next().value);
      return { ...receipt };
    },
    latest(sessionId) {
      const receipt = latestBySession.get(sessionId);
      if (!receipt) return null;
      if (now() >= receipt.expiresAt) {
        latestBySession.delete(sessionId);
        return null;
      }
      return { ...receipt };
    },
  };
}

/**
 * Give one real human message precedence in a running, already-bound primary.
 * Returns a delivery outcome for the plugin UI; never emits synthetic messages.
 */
export function prioritizePrimaryUserMessage(agent, message) {
  if (!agent || agent.status !== 'running') return { handled: false, delivery: 'idle-or-missing' };
  if (!message || !message.id || message.source?.kind !== 'user') return { handled: false, delivery: 'not-human' };
  if (typeof agent.steer !== 'function' || typeof agent.inbox?.remove !== 'function') return { handled: false, delivery: 'unsupported' };
  const nextTurn = Array.isArray(agent.inbox.nextTurn) ? agent.inbox.nextTurn : [];
  const nextStep = Array.isArray(agent.inbox.nextStep) ? agent.inbox.nextStep : [];
  const pending = nextTurn.some((item) => item.id === message.id) || nextStep.some((item) => item.id === message.id);
  // A nested inserted event from our own steer/followup has already been
  // claimed by the outer call. Treat it as handled so the outer event owns
  // the single receipt; the existing post-send plan review still runs once
  // on this nested event, while the outer call returns without duplicating it.
  if (attempted.has(message)) return { handled: true, delivery: 'already' };
  if (!pending) return { handled: false, delivery: 'not-pending' };
  // Already at the next step boundary: the host has prioritized it, so do not
  // move or deliver it a second time.
  if (!nextTurn.some((item) => item.id === message.id) && nextStep.some((item) => item.id === message.id)) {
    return { handled: true, delivery: 'stepped', alreadyStepped: true };
  }
  attempted.add(message);
  const removed = agent.inbox.remove(message.id);
  if (removed === false) return { handled: false, delivery: 'not-pending' };

  // Only preference reordering: no cancel, no abort, no followup wake race.
  try {
    agent.steer(message);
  } catch (error) {
    // The message was already accepted by the host; do not lose it if a host
    // refuses steering. Restore the same object and leave the live driver or a
    // normal follow-up to process it as before. Legacy hosts may omit append.
    const isPending = () => [agent.inbox.nextTurn, agent.inbox.nextStep]
      .some((queue) => Array.isArray(queue) && queue.some((item) => item.id === message.id));
    try {
      if (!isPending() && typeof agent.followup === 'function') agent.followup(message);
    } catch { /* try the final append fallback below */ }
    try {
      if (isPending()) return { handled: true, delivery: 'queued', error };
      if (typeof agent.inbox.append === 'function') {
        agent.inbox.append('next-turn', message);
        return { handled: true, delivery: 'queued', restored: true, error };
      }
    } catch { /* report the original delivery failure below */ }
    return { handled: false, delivery: 'failed', error };
  }
  return { handled: true, delivery: 'stepped' };
}

// Backwards-compatible boolean helper for callers that only need "the primary
// accepted this message through the priority path".
export function steerPrimaryUserMessage(agent, message) {
  return prioritizePrimaryUserMessage(agent, message).handled;
}

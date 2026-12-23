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
// inbox.remove(id) followed by agent.steer(message). The installed host emits
// the nested inbox/inserted event with a fresh, deeply-frozen copy from its
// durable log, so remembering object identities misses our own echo. Worse,
// while a running turn is already aborting the host deliberately reroutes a
// steer into next-turn; an unrecognised clone would then be removed and steered
// again, recursively, until the host runs out of call stack. Track the
// synchronous delivery by owning agent and message id instead. The guard is
// active only while this call operates the host, never as a permanent claim on
// an id, and also covers followup()/append() fallbacks that re-emit the message.
const activeDeliveries = new WeakMap();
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
  if (!agent) return { handled: false, delivery: 'idle-or-missing' };
  if (!message || !message.id || message.source?.kind !== 'user') return { handled: false, delivery: 'not-human' };
  // This is the host's synchronous echo of our own remove/steer/fallback,
  // whether it carries the same object or a clone with the same id. The outer
  // call owns the single receipt and the nested event owns the single review.
  if (activeDeliveries.get(agent)?.has(message.id)) return { handled: true, delivery: 'already' };
  if (agent.status !== 'running') return { handled: false, delivery: 'idle-or-missing' };
  if (typeof agent.steer !== 'function' || typeof agent.inbox?.remove !== 'function') return { handled: false, delivery: 'unsupported' };
  const nextTurn = Array.isArray(agent.inbox.nextTurn) ? agent.inbox.nextTurn : [];
  const nextStep = Array.isArray(agent.inbox.nextStep) ? agent.inbox.nextStep : [];
  const inTurn = nextTurn.some((item) => item.id === message.id);
  const inStep = nextStep.some((item) => item.id === message.id);
  if (!inTurn && !inStep) return { handled: false, delivery: 'not-pending' };
  // Already at the next step boundary: the host has prioritized it, so do not
  // move or deliver it a second time.
  if (!inTurn && inStep) {
    return { handled: true, delivery: 'stepped', alreadyStepped: true };
  }
  let deliveries = activeDeliveries.get(agent);
  if (!deliveries) {
    deliveries = new Set();
    activeDeliveries.set(agent, deliveries);
  }
  deliveries.add(message.id);
  try {
    const removed = agent.inbox.remove(message.id);
    if (removed === false) return { handled: false, delivery: 'not-pending' };

    // Only preference reordering: no cancel, no abort, no followup wake race.
    try {
      agent.steer(message);
      // An aborting driver routes steer to next-turn by design. The message is
      // still accepted once and the host latches its wake; report that actual
      // placement instead of claiming next-step priority or retrying in a loop.
      const queuedForStep = Array.isArray(agent.inbox.nextStep) && agent.inbox.nextStep.some((item) => item.id === message.id);
      const queuedForTurn = Array.isArray(agent.inbox.nextTurn) && agent.inbox.nextTurn.some((item) => item.id === message.id);
      if (queuedForStep) return { handled: true, delivery: 'stepped' };
      if (queuedForTurn) return { handled: true, delivery: 'queued', rerouted: true };
      throw new Error('host did not retain the steered message');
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
          try {
            agent.inbox.append('next-turn', message);
          } catch {
            // A host may commit an append and then report an error while
            // notifying another listener. Check the queue, never append twice.
          }
          if (isPending()) return { handled: true, delivery: 'queued', restored: true, error };
        }
      } catch { /* report the original delivery failure below */ }
      return { handled: false, delivery: 'failed', error };
    }
  } finally {
    deliveries.delete(message.id);
    if (deliveries.size === 0) activeDeliveries.delete(agent);
  }
}

// Backwards-compatible boolean helper for callers that only need "the primary
// accepted this message through the priority path".
export function steerPrimaryUserMessage(agent, message) {
  return prioritizePrimaryUserMessage(agent, message).handled;
}

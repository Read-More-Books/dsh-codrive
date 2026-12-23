// A bound primary session is a coordinator, not a serial worker. A new human
// message must not sit behind its current turn or wait for a tool step to end.
//
// The installed host exposes the same primitives used by its own Stop-then-send
// flow. cancel({ kind: 'user' }, { keepInbox: true }) keeps other queued messages
// and aborts the active turn. A following steer(message) then takes the host's
// waking-after-abort path: it queues the exact original message for the next
// turn and latches a wake when the aborted activity becomes idle. Order matters:
// steering before canceling does not latch that wake. When older follow-ups
// are waiting for turns, the public Inbox.prepend moves this same message to
// the next-turn head so the new human input, not stale queued work, goes first.
//
// Older/incompatible hosts without cancel still get the previous safe fallback:
// move next-turn input to next-step. Never edit, copy, or fabricate a message.
// The WeakSet ignores the synchronous inbox/inserted events caused by our own
// steer/followup calls, preventing re-entry and duplicate receipts/reviews.
const attempted = new WeakSet();
const RECEIPT_TTL_MS = 90_000;
const RECEIPT_DELIVERIES = new Set(['preempted', 'stepped', 'queued']);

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
  // A native explicit steer is already at the next step boundary. Do not
  // abort useful work or move an input that the host has already prioritized.
  if (!nextTurn.some((item) => item.id === message.id) && nextStep.some((item) => item.id === message.id)) {
    return { handled: true, delivery: 'stepped', alreadyStepped: true };
  }
  attempted.add(message);
  const removed = agent.inbox.remove(message.id);
  if (removed === false) return { handled: false, delivery: 'not-pending' };

  let aborted = false;
  let cancelError = null;
  if (typeof agent.cancel === 'function') {
    try {
      agent.cancel({ kind: 'user' }, { keepInbox: true });
      aborted = true;
    } catch (error) {
      cancelError = error;
    }
  }
  const placeAtHead = () => {
    if (!aborted || !Array.isArray(agent.inbox.nextTurn)
      || typeof agent.inbox.prepend !== 'function' || typeof agent.inbox.remove !== 'function') return { hoisted: false, orderError: null };
    let hoisted = false;
    let orderError = null;
    const tail = agent.inbox.nextTurn.findIndex((item) => item.id === message.id);
    if (tail === 0) hoisted = true;
    if (tail > 0) {
      try {
        if (agent.inbox.remove(message.id)) {
          try {
            agent.inbox.prepend('next-turn', message);
            hoisted = agent.inbox.nextTurn[0] === message;
          } catch (error) {
            // Never strand the original after moving it out of the tail. The
            // ordinary append is the same recovery as a refused steer.
            if (typeof agent.inbox.append === 'function' && !agent.inbox.nextTurn.some((item) => item.id === message.id)) {
              agent.inbox.append('next-turn', message);
            }
            orderError = error;
          }
        }
      } catch (error) {
        orderError = error;
      }
    }
    return { hoisted, orderError };
  };
  try {
    agent.steer(message);
  } catch (error) {
    // The message was already accepted by the host; do not lose it if a host
    // refuses steering. followup also takes the waking-after-abort path here.
    try {
      if (typeof agent.followup === 'function') {
        agent.followup(message);
        const { hoisted, orderError } = placeAtHead();
        return { handled: true, delivery: 'queued', error, ...(hoisted ? { hoisted } : {}), ...(orderError ? { orderError } : {}), ...(cancelError ? { cancelError } : {}) };
      }
    } catch { /* restore the host-owned message below */ }
    try {
      if (typeof agent.inbox.append === 'function') {
        agent.inbox.append('next-turn', message);
        return { handled: true, delivery: 'queued', restored: true, error, ...(cancelError ? { cancelError } : {}) };
      }
    } catch { /* report the original failure below */ }
    return { handled: false, delivery: 'failed', error, ...(cancelError ? { cancelError } : {}) };
  }
  const { hoisted, orderError } = placeAtHead();
  return {
    handled: true,
    delivery: aborted ? 'preempted' : 'stepped',
    ...(hoisted ? { hoisted: true } : {}),
    ...(orderError ? { orderError } : {}),
    ...(cancelError ? { error: cancelError } : {}),
  };
}

// Backwards-compatible boolean helper for callers that only need "the primary
// accepted this message through the priority path".
export function steerPrimaryUserMessage(agent, message) {
  return prioritizePrimaryUserMessage(agent, message).handled;
}

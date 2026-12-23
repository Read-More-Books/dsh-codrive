// A bound primary session is a dispatcher, not a serial worker. When the host
// puts a human follow-up behind an active turn, move that same message to the
// next-step queue so the coordinator can read it without waiting for its
// current turn to finish. This never edits, copies, or wakes an idle session.
//
// The host's own steer-queued-item command uses the same primitives:
// inbox.remove(id) followed by agent.steer(message). Remember attempted
// message objects because steer synchronously emits another inbox/inserted
// event, and a failed steer may restore the message with followup().
const attempted = new WeakSet();

export function steerPrimaryUserMessage(agent, message) {
  if (!agent || agent.status !== 'running') return false;
  if (!message || !message.id || message.source?.kind !== 'user') return false;
  if (typeof agent.steer !== 'function' || typeof agent.inbox?.remove !== 'function') return false;
  const nextTurn = Array.isArray(agent.inbox.nextTurn) ? agent.inbox.nextTurn : [];
  const nextStep = Array.isArray(agent.inbox.nextStep) ? agent.inbox.nextStep : [];
  if (!nextTurn.some((item) => item.id === message.id)) return false;
  if (nextStep.some((item) => item.id === message.id)) return false;
  if (attempted.has(message)) return false;
  attempted.add(message);
  const removed = agent.inbox.remove(message.id);
  if (removed === false) return false;
  try {
    agent.steer(message);
  } catch (error) {
    try {
      if (typeof agent.followup === 'function') agent.followup(message);
    } catch { /* keep the original host error; at worst the restored message is still pending */ }
    throw error;
  }
  return true;
}

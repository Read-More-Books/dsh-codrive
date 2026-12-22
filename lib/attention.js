// One authoritative derivation of "what still needs the user's action".
// This is a projection, never persisted: it cannot drift from the records.

function blockingReview(review) {
  return Boolean(
    review && review.id &&
    review.status === 'needs_choice' &&
    review.needsChoice === true &&
    review.ambiguity?.planImpact === true &&
    review.signoff?.status === 'pending',
  );
}

/**
 * @param {{state: any, reviews?: any[], canAct?: boolean}} input
 * Only open questions, blocking unsent input reviews and needs_review steps of
 * the ACTIVE plan count. Drafts, archived entries, settled reviews, lanes and
 * cancelled plans are history/context, never user chores.
 */
export function deriveAttention({ state, reviews = [], canAct = true } = {}) {
  const core = state || {};
  const questions = canAct && Array.isArray(core.questions) ? core.questions.filter((q) => q && q.status === 'open') : [];
  // v0.29: messages are already sent before review. Only a recorded
  // post-send plan conflict that the user has not acknowledged is a chore.
  const inputReviews = canAct && Array.isArray(core.postReviews)
    ? core.postReviews.filter((r) => r && r.status === 'conflict' && !r.acknowledgedAt)
    : [];
  const progress = canAct && core.progress?.status === 'active' ? core.progress : null;
  const progressSteps = progress && Array.isArray(progress.steps) ? progress.steps.filter((s) => s && s.status === 'needs_review') : [];
  const items = [
    ...inputReviews.map((r) => ({ kind: 'postReview', id: r.id, targetTab: 'flow' })),
    ...progressSteps.map((s) => ({ kind: 'progressStep', id: s.id, targetTab: 'progress' })),
    ...questions.map((q) => ({ kind: 'question', id: q.id, targetTab: 'inbox' })),
  ];
  const byKind = { questions: questions.length, inputReviews: inputReviews.length, progressSteps: progressSteps.length };
  return {
    schema: 1,
    canAct: Boolean(canAct),
    total: items.length,
    byKind,
    items,
    reviewIds: inputReviews.map((r) => r.id),
    stepIds: progressSteps.map((s) => s.id),
    questionIds: questions.map((q) => q.id),
    nextTab: inputReviews.length ? 'flow' : progressSteps.length ? 'progress' : questions.length ? 'inbox' : null,
  };
}

export function reviewNeedsAttention(review) {
  return blockingReview(review);
}

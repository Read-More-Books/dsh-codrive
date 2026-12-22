import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveAttention, reviewNeedsAttention } from '../lib/attention.js';

const review = (id, extra = {}) => ({
  id, status: 'needs_choice', needsChoice: true, ambiguity: { planImpact: true },
  signoff: { status: 'pending' }, ...extra,
});

test('attention counts only actionable current items and ignores history/drafts', () => {
  const state = {
    questions: [{ id: 'q1', status: 'open' }, { id: 'q2', status: 'answered' }, { id: 'q3', status: 'cancelled' }],
    progress: { status: 'active', steps: [
      { id: 'p1', status: 'needs_review' }, { id: 'p2', status: 'verified' },
      { id: 'p3', status: 'in_progress' }, { id: 'p4', status: 'needs_review' },
    ] },
    entries: [{ id: 'e1', status: 'active', confirmation: { status: 'unconfirmed' } }, { id: 'e2', status: 'retired' }],
    lanes: [{ id: 'l1', verificationStatus: 'pending' }],
    postReviews: [
      { id: 'post1', status: 'conflict', raw: '改个方向' },
      { id: 'post2', status: 'conflict', acknowledgedAt: '2026-12-22T00:00:00.000Z' },
      { id: 'post3', status: 'reviewing' }, { id: 'post4', status: 'passed' },
      { id: 'post5', status: 'unavailable' },
    ],
  };
  const reviews = [review('r1'), review('r2', { signoff: { status: 'auto' } }),
    review('r3', { status: 'applied', signoff: { status: 'signed' } }),
    review('r4', { needsChoice: false }), review('r5', { ambiguity: { planImpact: false } }),
    review('r6', { status: 'superseded', signoff: { status: 'pending' } })];
  const a = deriveAttention({ state, reviews, canAct: true });
  assert.deepEqual(a.byKind, { questions: 1, inputReviews: 1, progressSteps: 2 });
  assert.equal(a.total, 4);
  // Old pre-send wording suggestions never become tasks or confirmations.
  assert.deepEqual(a.reviewIds, ['post1']);
  assert.deepEqual(a.stepIds, ['p1', 'p4']);
  assert.equal(a.nextTab, 'flow');
  assert.equal(reviews.map(reviewNeedsAttention).filter(Boolean).length, 1);
});

test('cancelled plans, read-only viewers and cleared records produce zero chores', () => {
  const state = { questions: [{ id: 'q1', status: 'open' }], progress: { status: 'cancelled', steps: [{ id: 'p1', status: 'needs_review' }] } };
  assert.equal(deriveAttention({ state, reviews: [review('r1')], canAct: false }).total, 0);
  const a = deriveAttention({ state, reviews: [], canAct: true });
  assert.deepEqual(a.byKind, { questions: 1, inputReviews: 0, progressSteps: 0 });
  assert.equal(a.nextTab, 'inbox');
  assert.equal(deriveAttention({ state: { progress: null }, reviews: [], canAct: true }).total, 0);
});

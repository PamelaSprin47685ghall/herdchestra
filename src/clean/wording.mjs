// Fixed, task-independent copy for the model. Selection and accounting belong
// to the ledger. These renderers never classify the scientific content of a bet.
export const BET_DESCRIPTION =
  "Make an honest prediction. Be ready to reflect when the observation is surprisingly different from your expectation.";

export const REFRAME_DESCRIPTION =
  'Close one real surprise (badId); this is not a request to start investigating. Within the review scope, gather actual measurements with herdBet.reviewProbeFor=badId as needed. This tool exits that scope on evidence. For a local fix, instrument failure, or limit of the evidence, pass finding {kind: local|instrument|limit, receiptId, quote, conclusion}. Quote exact measured output, not a plan. A local fix needs a follow-up receipt. A limit is not proof of a repair. No axis or score is awarded. Alternatively submit a complete phi + separate + collapse + transfer in one call: x is the actual sample; fields require JSON. Only a later independent transfer can support the provisional axis.';

export function scopeLine(ids) {
 return ids.length ? `You are in a REFRAME SCOPE. Pending: ${ids.join(', ')}. Measure with herdBet.reviewProbeFor. Only reframe closes the selected issue. Your task is to complete the current scope and exit it as soon as possible.` : '';
}

export const GROUP_REFRAME_GUIDANCE =
  "Pick a real surprise. What did that receipt measure, and what remains unknown? If the evidence is not in, make the next useful measurement rather than filing a plan. Occam’s razor: prefer a modest conjecture that predicts a fresh case to invented comparison samples.";

export const LOW_INFORMATION_MATCHES =
  "Recent confident bets mostly matched. Streetlight effect: did the easy check settle the important question? If not, test a contrast that changes your next decision. If the question is settled, return to the task.";
export const OVERCONFIDENT_MISSES =
  "Several results went against confident bets. Which premise failed: the behavior you expected or how it was printed? Check the distinction before adding an exception. Use your actual confidence.";
export const LOW_ENTROPY_NEUTRAL =
  "Recent bets were near certainty. That describes confidence, not correctness. If an important decision is still open, test what would distinguish the alternatives; do not adjust k for the scoreboard.";

export function surpriseFact({ id, bits, matched, combo, cross = false }) {
  return [
    `${id}: ${matched ? 'unexpected match' : 'unexpected rejection'} (${Number(bits).toFixed(2)} bits). Combo ${combo}.`,
    cross ? 'New jointly measured axis-value combination (not proof of interaction).' : '',
  ].filter(Boolean).join(' ');
}

export function settlementText({ discoveries = [], dry = 3 } = {}) {
  const ids = discoveries.length ? ` (${discoveries.join(', ')})` : '';
  return `Combo settled after ${dry} informative matches. Keep the evidence${ids}. Which distinction, if any, changed your next action? Carry that forward and leave the rest open. Return to the original task.`;
}

// Provide a directional message only when the ledger actually has that data.
// An unlikely *match* (p small) can be as surprising as an unlikely rejection.
export function lowInfoText({ unexpected, count } = {}) {
  if (Number.isInteger(unexpected) && Number.isInteger(count) && count > 0 &&
      unexpected >= 0 && unexpected <= count) {
    if (unexpected * 2 > count) return OVERCONFIDENT_MISSES;
    if (unexpected * 2 < count) return LOW_INFORMATION_MATCHES;
  }
  return LOW_ENTROPY_NEUTRAL;
}

// Axis definitions, prediction judgments and current attention are different ledgers.
// Only the working set is bounded. An observation can qualify a prediction;
// it does not erase the coordinate or turn one example into a universal law.
export const ACTIVE_AXIS_LIMIT = 128;
const clipped = x => String(x ?? '').trim().slice(0, 300);
function deepFreeze(x) {
  if (x && typeof x === 'object' && !Object.isFrozen(x)) {
    Object.freeze(x);
    for (const v of Object.values(x)) deepFreeze(v);
  }
  return x;
}
const fixed = x => deepFreeze(structuredClone(x));
export function axisFields() {
  return {axisSchema: 2, axes: [], activeIds: [], predictionVerdicts: [], axisEvents: []};
}
export function restoreAxes(state, raw) {
  if (raw.axisSchema === 2) {
    state.axes = raw.axes.map(fixed);
    state.predictionVerdicts = (raw.predictionVerdicts ?? []).map(fixed);
    state.axisEvents = (raw.axisEvents ?? []).map(fixed);
    state.activeIds = [...new Set(raw.activeIds ?? [])].filter(id => state.axes.some(a => a.id === id));
    // A real unresolved commitment must remain reachable even after restoration.
    if (state.transfer && state.axes.some(a => a.id === state.transfer.axisId) &&
        !state.activeIds.includes(state.transfer.axisId)) state.activeIds.push(state.transfer.axisId);
    return;
  }
  Object.assign(state, axisFields());
  for (const old of raw.axes) {
    const {status, transferReceipt, transferOutcome, transferPhi, expectedPhi, supersededBecause, ...definition} = old;
    state.axes.push(fixed(definition));
    state.activeIds.push(definition.id);
    // Older snapshots knew the last result but did not always retain its full wager.
    if (status && status !== 'provisional') state.predictionVerdicts.push(fixed({
      axisId:definition.id, status, receiptId:transferReceipt, outcome:transferOutcome,
      actualPhi:transferPhi, expectedPhi, reason:supersededBecause, migrated:true,
    }));
  }
}
export function axisView(state, id) {
  const definition = state.axes.find(a => a.id === id);
  if (!definition) return null;
  const last = state.predictionVerdicts.findLast(v => v.axisId === id) ?? null;
  return {...definition, activity:state.activeIds.includes(id) ? 'active' : 'parked',
    status:last?.status ?? 'provisional', lastPrediction:last,
    transferReceipt:last?.receiptId, transferOutcome:last?.outcome,
    expectedPhi:last?.expectedPhi, transferPhi:last?.actualPhi};
}
// Snapshot the *original commitment*, including which proposal was still
// untested; later axes or replay cannot revise its score or provenance.
export function finishTransfer(state, observation) {
  if (!state.transfer) return null;
  const commitment = state.transfer;
  const verdict = fixed({...observation, axisId:commitment.axisId,
    expectedPhi:commitment.expectedPhi, commitment});
  state.predictionVerdicts.push(verdict);
  state.transfer = null;
  return verdict;
}
function makeRoom(state) {
  while (state.activeIds.length >= ACTIVE_AXIS_LIMIT) {
    const eligible = state.activeIds.find(id => id !== state.transfer?.axisId);
    if (!eligible) throw Error('all active axes have unresolved commitments');
    state.activeIds.splice(state.activeIds.indexOf(eligible),1);
    state.axisEvents.push(fixed({op:'park',id:eligible,reason:'working set at capacity; oldest eligible axis'}));
  }
}
export function registerAxis(state, definition) {
  makeRoom(state);
  state.axes.push(fixed(definition));
  state.activeIds.push(definition.id);
}
function reaches(state, start, end) {
  const frontier=[start], visited=new Set();
  while (frontier.length) {
    const id=frontier.pop();
    if (id===end) return true;
    if (visited.has(id)) continue;
    visited.add(id);
    for (const e of state.axisEvents) if(e.op==='replace' && e.id===id) frontier.push(e.withId);
  }
  return false;
}
export function axisAction(state, input) {
  const reject = text => ({ok:false,text});
  const {op,id,withId}=input ?? {};
  const reason=typeof input?.reason==='string' ? clipped(input.reason) : '';
  if (!['park','wake','replace'].includes(op) || !state.axes.some(a=>a.id===id) || !reason)
    return reject('Name a known axis, choose park/wake/replace, and give a reason.');
  const active=state.activeIds.includes(id);
  if (op==='replace') {
    if (!active || id===withId || !state.axes.some(a=>a.id===withId) || reaches(state,withId,id))
      return reject('Replacement must link an active axis to a distinct known successor without a cycle.');
  } else if (active === (op==='wake')) {
    return {ok:true,text:id+' already '+(active ? 'active' : 'parked')+'; no new evidence.',axis:axisView(state,id)};
  }
  if (op!=='wake' && state.transfer?.axisId===id && input.untested!==true)
    return reject('This prediction is pending: test it, or explicitly mark untested with a reason.');
  if (op!=='wake' && state.transfer?.axisId===id)
    finishTransfer(state,{status:'untested',reason});
  if (op==='wake') {
    makeRoom(state); state.activeIds.push(id);
  } else {
    state.activeIds.splice(state.activeIds.indexOf(id),1);
    if (op==='replace' && !state.activeIds.includes(withId)) state.activeIds.push(withId);
  }
  state.axisEvents.push(fixed({op,id,...(op==='replace'?{withId}:{}),reason}));
  return {ok:true,text:id+': '+op+' recorded; previous judgments unchanged.',axis:axisView(state,id)};
}

import {activateD} from '../../experiments/ledger-d/index.mjs';
import {activatePlan} from '../../experiments/plan-910/host.mjs';
export function activate(pi){activateD(pi);activatePlan(pi);}
export default activate;

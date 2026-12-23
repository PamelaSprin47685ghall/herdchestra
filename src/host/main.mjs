import {activateRoundArm} from '../rounds/host.mjs';
// A is the default; set HERD_ROUND_ARM=B for the field experiment.
export function activate(pi){const arm=process.env.HERD_ROUND_ARM??'A';if(arm!=='A'&&arm!=='B')throw Error('Choose HERD_ROUND_ARM=A or B for this experimental checkout.'); return activateRoundArm(pi,{arm});}
export default activate;

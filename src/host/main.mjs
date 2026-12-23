import {activateRoundArm} from '../rounds/host.mjs';
// Select an experiment explicitly; never load the Shannon extension into an arm.
export function activate(pi){const arm=process.env.HERD_ROUND_ARM;if(arm!=='A'&&arm!=='B')throw Error('Choose HERD_ROUND_ARM=A or B for this experimental checkout.'); return activateRoundArm(pi,{arm});}
export default activate;

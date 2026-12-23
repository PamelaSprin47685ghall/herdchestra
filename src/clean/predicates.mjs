// Pure, bounded result predicates. No executable expressions or dynamic dispatch.
export const OPS = ["contains", "notContains", "equals", "regex", "exitCode", "lineCount", "number"];
const cmp = (x, op, y) => ({ eq: () => x === y, ne: () => x !== y, lt: () => x < y, le: () => x <= y, gt: () => x > y, ge: () => x >= y }[op]?.());
export const comparisons = ["eq", "ne", "lt", "le", "gt", "ge"];
export const isObject = x => x !== null && typeof x === "object" && !Array.isArray(x);
// A new wager names a decile, not a decimal. Its fixed midpoint is used only
// for scoring. Never apply this conversion to historical scored receipts.
export const isBeliefBand = k => Number.isInteger(k) && k >= 0 && k <= 9;
export function probabilityForBand(k) {
 if(!isBeliefBand(k)) throw RangeError('k must be an integer belief level from 0 to 9');
 return (k+.5)/10;
}
export function matchesTransferBand(commitment,k) {
 if(!commitment || !isBeliefBand(k)) return false;
 if(Object.hasOwn(commitment,'k')) return commitment.k===k;
 // Old pending pledges have exact p only. The new observation can be linked
 // from its containing decile; the pledge itself is never rounded or rescored.
 return Number.isFinite(commitment.p) && commitment.p>=0 && commitment.p<=1 &&
  Math.min(9,Math.floor(commitment.p*10))===k;
}
export function validateBet(bet) {
 if (!isObject(bet)) return "bet is required: specify a testable H0 and an integer belief level k (0–9)";
 if (!isBeliefBand(bet.k) || Object.hasOwn(bet,'p')) return "supply k as an integer level from 0 to 9; do not submit a decimal probability p";
 if (bet.reviewProbeFor !== undefined && (typeof bet.reviewProbeFor !== "string" || !bet.reviewProbeFor)) return "reviewProbeFor must name a real surprise receipt";
 if (bet.transferOf !== undefined && (typeof bet.transferOf !== "string" || !bet.transferOf)) return "transferOf must be a known pending axis ID";
 if (bet.axes !== undefined && (!Array.isArray(bet.axes) || bet.axes.length > 4 || bet.axes.some(x=>typeof x!=="string"||!x))) return "axes must be up to four known axis IDs";
 const a=bet.assertH0;
 if (!isObject(a) || !OPS.includes(a.op)) return `assertH0.op must be one of ${OPS.join(", ")}`;
 if (["contains","notContains","equals","regex"].includes(a.op)) {
  if (typeof a.value !== "string" || a.value.length > 512 || (!a.value && a.op!=="equals")) return "string predicate requires a specific, bounded value";
  if (a.op==="regex") {try {compileRegex(a.value,a.flags);} catch(e){return String(e.message);} }
 } else if (!comparisons.includes(a.cmp) || !Number.isFinite(a.value)) return "numeric predicate requires finite value and comparison";
 return null;
}
function compileRegex(source, flags="") {
 if (typeof flags!=="string" || !/^[imu]*$/.test(flags) || new Set(flags).size!==flags.length) throw Error("regex flags must be unique i, m, u only");
 // Bounded regular expressions: simple groups/classes/alternation and quantifiers.
 // Reject nested/per-group repeats and backreferences to avoid pathological matching.
 if (source.length>256 || /\\[1-9]|\(\?[<!=]|\)[+*?{]|\{\d{4,}|\.\*[+*?{]/.test(source)) throw Error("use a bounded linear-style regex; avoid grouped repetition or backreferences");
 return new RegExp(source, flags);
}
export function resultText(result) {
 if (typeof result === "string") return result;
 if (!result || typeof result !== "object") return null;
 if (Array.isArray(result.content)) {
  const blocks=result.content.filter(c=>c?.type==="text" && typeof c.text==="string");
  if (blocks.length) return blocks.map(c=>c.text).join("\n");
 }
 return typeof result.text==="string" ? result.text : null;
}
export function exitCode(result) {
 for(const c of [result?.details?.exitCode,result?.exitCode,result?.details?.exit_code]) if(Number.isInteger(c)) return c;
 return null;
}
// Do not misclassify a failing test or an ordinary negative result as invalid.
export function invalidReason(result, thrown=null) {
 const code=thrown?.code ?? result?.details?.code ?? result?.code;
 if (["ENOENT","EACCES","EPERM","ABORT_ERR","INVALID_REGEX","INVALID_ARGUMENT","INVALID_ARGS","PARSE_ERROR","INVALID_COMMAND","INVALID_EXPERIMENT"].includes(code)) return `${code}: experiment did not execute as intended`;
 if (thrown?.name==="AbortError") return "aborted";
 if (thrown instanceof SyntaxError) return "syntax error before result";
 if(thrown) return "tool threw without a result";
 if(result?.isError===true && exitCode(result)===null) return "tool reported an error without a measurable execution outcome";
 return null;
}
export function testAssertion(assertion,result) {
 const txt=resultText(result);
 let observed, truth;
 switch(assertion.op) {
 case "contains": if(txt===null)break; truth=txt.includes(assertion.value);observed=truth?"substring present":"substring absent";break;
 case "notContains": if(txt===null)break; truth=!txt.includes(assertion.value);observed=truth?"substring absent":"substring present";break;
 case "equals": if(txt===null)break; truth=txt===assertion.value;observed=truth?"exact match":"different text";break;
 case "regex": if(txt===null||txt.length>65536)break; truth=compileRegex(assertion.value,assertion.flags).test(txt);observed=truth?"regex matched":"regex did not match";break;
 case "exitCode": observed=exitCode(result);if(observed!==null)truth=cmp(observed,assertion.cmp,assertion.value);break;
 case "lineCount": if(txt===null)break;observed=txt.length?txt.replace(/\r?\n$/,"").split(/\r?\n/).length:0;truth=cmp(observed,assertion.cmp,assertion.value);break;
 case "number": if(txt===null||!txt.trim()||!/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/.test(txt.trim()))break;observed=Number(txt);if(Number.isFinite(observed))truth=cmp(observed,assertion.cmp,assertion.value);break;
 }
 if(typeof truth!=="boolean") return {valid:false,reason:"result does not support this predicate (no fabricated observation)"};
 return {valid:true,truth,observed};
}
export function score(p,truth) {
 const y=truth?1:0, q=truth?p:1-p;
 return {entropy:-p*Math.log2(p)-(1-p)*Math.log2(1-p),surprise:-Math.log2(q),brier:(p-y)**2};
}
export function fmtAssertion(a) { return `${a.op}${a.cmp?` ${a.cmp}`:""} ${JSON.stringify(a.value)}${a.flags?` flags=${a.flags}`:""}`; }

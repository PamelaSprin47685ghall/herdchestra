// A small expression language: arithmetic, comparison, fields, and pure helpers.
// This is an interpreter, NOT JavaScript eval. Samples are ordinary JSON or text.
const tokenize = source => {
 if(typeof source!=="string"||!source.trim()||source.length>320) throw Error("phi must be a short derived expression");
 const re=/\s*(?:(\d+(?:\.\d+)?(?:e[+-]?\d+)?)|("(?:[^"\\]|\\.)*")|([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)|(===|!==|==|!=|<=|>=|&&|\|\||[()+\-*/%,<>!]))/iy;
 const tokens=[]; let pos=0;
 while(pos<source.length){ if(!source.slice(pos).trim())break;re.lastIndex=pos;const m=re.exec(source);if(!m)throw Error(`invalid phi token near ${pos}`);pos=re.lastIndex;tokens.push(m[1]?{kind:"value",v:Number(m[1])}:m[2]?{kind:"value",v:JSON.parse(m[2])}:m[3]?{kind:"id",v:m[3]}:{kind:"op",v:m[4]});if(tokens.length>100)throw Error("phi expression too large"); }
 return tokens;
};
const prec={"||":1,"&&":2,"==":3,"===":3,"!=":3,"!==":3,"<":4,"<=":4,">":4,">=":4,"+":5,"-":5,"*":6,"/":6,"%":6};
const own=(o,k)=>o!==null&&typeof o==="object"&&Object.hasOwn(o,k);
function field(sample,name){if(name==="x")return sample;if(name==="true")return true;if(name==="false")return false;if(name==="null")return null;let x=sample;for(const k of name.split(".")){if(k==="__proto__"||k==="constructor"||k==="prototype"||!own(x,k))throw Error(`unavailable field ${name}`);x=x[k];}return x;}
const fn={len:x=>typeof x==="string"||Array.isArray(x)?x.length:NaN,trim:x=>typeof x==="string"?x.trim():null,contains:(x,y)=>typeof x==="string"&&typeof y==="string"?x.includes(y):null,abs:x=>typeof x==="number"?Math.abs(x):NaN,min:(a,b)=>Math.min(a,b),max:(a,b)=>Math.max(a,b)};
function bin(op,a,b){switch(op){case"||":return Boolean(a)||Boolean(b);case"&&":return Boolean(a)&&Boolean(b);case"==":case"===":return a===b;case"!=":case"!==":return a!==b;case"<":return a<b;case"<=":return a<=b;case">":return a>b;case">=":return a>=b;case"+":return typeof a==="number"&&typeof b==="number"?a+b:NaN;case"-":return a-b;case"*":return a*b;case"/":return a/b;case"%":return a%b;default:throw Error("unknown operation");}}
export function evaluatePhi(source,sample){const t=tokenize(source);let i=0;
 const peek=()=>t[i]?.v, eat=x=>{if(peek()!==x)throw Error(`expected ${x}`);i++;};
 function atom(){const x=t[i++];if(!x)throw Error("incomplete phi");if(x.kind==="value")return x.v;if(x.kind==="op"&&x.v==="("){const v=expr(0);eat(")");return v;}if(x.kind==="op"&&["!","-"].includes(x.v)){const v=atom();return x.v==="!"?!v:-v;}if(x.kind==="id"){if(peek()==="("){if(!Object.hasOwn(fn,x.v))throw Error("unknown phi helper");i++;const a=[];if(peek()!==")"){a.push(expr(0));while(peek()===","){i++;a.push(expr(0));}}eat(")");return fn[x.v](...a);}return field(sample,x.v);}throw Error("invalid phi expression");}
 function expr(p){let a=atom();while(Object.hasOwn(prec,peek())&&prec[peek()]>=p){const op=t[i++].v;const b=expr(prec[op]+1);a=bin(op,a,b);}return a;}
 const v=expr(0);if(i!==t.length)throw Error("unexpected phi suffix");if(typeof v==="number"&&!Number.isFinite(v))throw Error("nonfinite phi value");if(!["boolean","number","string"].includes(typeof v)&&v!==null)throw Error("phi must produce a scalar, not the raw sample");if(typeof v==="string"&&v.length>512)throw Error("phi result too large");return v;}
export function sampleFromText(text){try{return JSON.parse(text);}catch{return text;}}
export function stable(x){if(x===undefined)return "undefined";if(x===null||typeof x!=="object")return JSON.stringify(x);if(Array.isArray(x))return `[${x.map(stable).join(",")}]`;return `{${Object.keys(x).sort().map(k=>JSON.stringify(k)+":"+stable(x[k])).join(",")}}`;}

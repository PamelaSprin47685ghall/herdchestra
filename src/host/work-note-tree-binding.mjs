// Named by the existing root session, never by model-supplied arguments.
// Native children get this binding only after the existing official-fork lookup.
// For a disk session, another activation/restart opens the same ordinary DB.
import { isAbsolute } from 'node:path';
import { openWorkNoteTree } from './work-note-tree-store.mjs';
const bindings = new WeakMap(), pointers = new WeakMap(), files = new Map();
const fileOf = file => typeof file==='string' && isAbsolute(file) ? file : null;
function reference(file,cwd) {
 return {file,cwd,users:0,opened:null,
  get store() {return this.opened??=openWorkNoteTree(this.file?this.file+'.herd-work-notes.sqlite':null);}
 };
}
function attach(m,ref) {
 const sid=m?.getSessionId?.();if(!sid||!ref)return null;
 const old=bindings.get(m);
 if(old?.sid===sid&&old.ref===ref)return ref;
 if(old)releaseWorkTree(m);
 ++ref.users;bindings.set(m,{sid,ref});return ref;
}
export function rootWorkTree(m){
 const sid=m?.getSessionId?.();if(!sid)return null;
 const file=fileOf(m.getSessionFile?.());
 const existing=bindings.get(m);
 if(existing?.sid===sid&&existing.ref.file===file)return existing.ref;
 const cwd=m.getCwd?.()??null;
 const ref=(file&&files.get(file))||reference(file,cwd);
 if(file)files.set(file,ref);
 return attach(m,ref);
}
export function workTreeRef(m){
 const row=bindings.get(m);return row?.sid===m?.getSessionId?.()?row?.ref:null;
}
export function rememberWorkTreePointer(m,pointer){
 const ref=workTreeRef(m);if(ref&&pointer&&typeof pointer==='object')pointers.set(pointer,ref);
}
export function joinWorkTree(m,pointer,parentFile){
 const sid=m?.getSessionId?.();if(!sid||!pointer)return null;
 const verified=fileOf(parentFile);
 // An immediate parent's exact file is part of the ordinary native fork marker.
 if(verified&&fileOf(pointer.sessionFile)!==verified)return null;
 let ref=pointers.get(pointer)||(verified&&files.get(verified));
 const cwd=m.getCwd?.()??null;
 if(ref?.cwd&&cwd&&ref.cwd!==cwd)return null;
 if(!ref&&verified) {ref=reference(verified,cwd);files.set(verified,ref);}
 return attach(m,ref);
}
export function releaseWorkTree(m){
 const row=bindings.get(m);if(!row)return;
 bindings.delete(m);const ref=row.ref;
 if(--ref.users===0){
  if(ref.file&&files.get(ref.file)===ref)files.delete(ref.file);
  if(ref.file) {ref.opened?.close();ref.opened=null;}
 }
}

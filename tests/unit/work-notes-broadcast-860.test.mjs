// Verify that actual commits, not replayed per-session deltas, drive broadcasts.
import { test, expect } from 'bun:test';
import { openWorkNoteTree } from '../../src/host/work-note-tree-store.mjs';
import { projectTreeFeed, TREE_NOTICE } from '../../src/host/work-note-tree-feed.mjs';
import { reflect } from '../../src/core/domain/work-hindsight.mjs';
function manager(id) {
 const rows=[];
 return {rows,getSessionId:()=>id,getBranch:()=>rows,
  appendMessage:message=>rows.push({type:'message', message}),
  appendCustomEntry:(customType,data)=>rows.push({type:'custom',customType,data})};
}
test('a long committed change is announced once in order to the same tree only',()=>{
 const common=openWorkNoteTree(null), other=openWorkNoteTree(null), parent=manager('parent'), sibling=manager('sibling'), stranger=manager('other');
 for(const [m,s] of [[parent,common],[sibling,common],[stranger,other]])projectTreeFeed(m,[],s);
 const all=Array.from({length:39},(_,i)=>'v'+i);
 const x=common.transact('child','call',h=>({state:reflect(h.state,{op:'REPLACE',axes:{invoice:all}}),history:h.history,notice:{op:'REPLACE',added:all.map(v=>'/hindsight/invoice/'+v),removed:[]}}));
 for(const m of [parent,sibling]) {
  const view=projectTreeFeed(m,[],common);
  const notices=view.messages.filter(y=>y.customType===TREE_NOTICE).map(y=>JSON.parse(y.content.split('\n').at(-1)));
  expect(notices.flatMap(n=>n.added)).toEqual(all.map(v=>'/hindsight/invoice/'+v));
  expect(notices.map(n=>n.part)).toEqual([1,2,3]);
  for(const n of notices) expect([n.revision,n.submittedAt,n.source,n.call]).toEqual([x.revision,x.submittedAt,'child','call']);
  expect(notices.at(-1).sharedSnapshot.revision).toBe(x.revision);
  const count=m.rows.length;projectTreeFeed(m,view.messages,common);expect(m.rows.length).toBe(count);
 }
 expect(projectTreeFeed(stranger,[],other).messages).toEqual([]);
 expect(other.read().revision).toBe(0);
});

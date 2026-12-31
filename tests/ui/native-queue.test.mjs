import { expect, test } from "bun:test";
import { bindNativeQueue } from "../../src/ui/runtime/native-queue.mjs";

test("two viewers can edit or withdraw only the pending object they saw", () => {
	const entry = () => ({role:"user",attribution:"user",content:[{type:"text",text:"same"}]});
	const first = entry(), last = entry();
	let queue = [first,last], latest, listener;
	const agent = {peekSteeringQueue:()=>[],peekFollowUpQueue:()=>queue,replaceQueue:(_,next)=>{queue=next;listener({type:"queue_update"});}};
	const session = {agent,subscribe:cb=>(listener=cb,()=>{}),getQueuedMessages:()=>({steering:[],followUp:["same",...queue.map(q=>q.content[0].text)]}),
		withdrawQueuedMessage(ref){if (!queue.includes(ref)) return false; agent.replaceQueue(null,queue.filter(x=>x!==ref)); return true;}};
	const binding = bindNativeQueue(session, q=>{latest=q;});
	const [delivering,a,b] = latest.itemIds.followUp;
	expect(delivering).toBeNull();
	expect(a).not.toBe(b);
	expect(binding.change({itemId:b,action:"edit",text:"new"}).ok).toBe(true);
	expect(queue[0]).toBe(first);
	expect(binding.change({itemId:b,action:"withdraw"}).ok).toBe(false);
	expect(binding.change({itemId:latest.itemIds.followUp[2],action:"withdraw"}).ok).toBe(true);
	expect(queue).toEqual([first]);
	queue=[];expect(binding.change({itemId:a,action:"edit",text:"late"}).ok).toBe(false);
});

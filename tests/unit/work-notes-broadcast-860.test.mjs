import { test, expect } from "bun:test";
import {
	attachBlogBroadcast, detachBlogBroadcast, queueBlogBroadcast,
	queueWorkNoteBroadcast, withBlogBroadcast,
} from "../../src/host/blog-broadcast.mjs";

function session(id, parentSession = null) {
	const journal = [], messages = [{ role: "user", content: "Ordinary invoice example" }];
	const localNotes = { "/hindsight/local/rounding": { text: "rounding" } };
	let initiated = 0, rejectPersist = false;
	const value = {
		sessionManager: {
			getSessionId: () => id,
			getSessionFile: () => id + ".jsonl",
			getCwd: () => "/fixture",
			getHeader: () => ({ parentSession }),
			appendMessage: msg => {
				if (rejectPersist) throw new Error("synthetic journal failure");
				journal.push(msg);
			},
		},
		agent: { state: { messages, localNotes }, prompt: () => initiated++, steer: () => initiated++ },
	};
	return { value, journal, messages, localNotes, initiated: () => initiated, fail: v => { rejectPersist = v; } };
}
const drain = (s, copy = false) => withBlogBroadcast(s.value, copy ? { messages: [...s.messages] } : undefined, s.messages);

test("committed PUT/REPLACE reach the related ordinary work sessions as notes only", () => {
	const main = session("plan-main"), child = session("plan-child", "plan-main.jsonl"), sibling = session("plan-sibling", "plan-main.jsonl"), other = session("separate-root-same-workspace");
	for (const [s, childFlag] of [[main,false],[child,true],[sibling,true],[other,false]]) attachBlogBroadcast(s.value, childFlag);
	try {
		const unchanged = structuredClone(main.localNotes);
		queueWorkNoteBroadcast(child.value, { call: "c1", op: "PUT", added: ["/hindsight/rounding/tie"], removed: [] });
		queueWorkNoteBroadcast(child.value, { call: "c2", op: "REPLACE", added: ["/hindsight/rounding/negative"], removed: ["/hindsight/rounding/tie"] });
		queueWorkNoteBroadcast(child.value, { call: "noop", op: "PUT", added: [], removed: [] });
		queueWorkNoteBroadcast(child.value, { call: "sorry", op: "sorry", added: ["/hindsight/no/op"], removed: [] });
		expect(drain(child)).toBeUndefined();
		for (const target of [main,sibling]) {
			expect(drain(target).messages).toHaveLength(2);
			expect(target.journal).toHaveLength(1);
			const notice = target.journal[0], lines = notice.content.split("\n");
			expect(notice).toMatchObject({ role: "custom", customType: "herdchestra-work-note-broadcast", display: false, attribution: "agent" });
			expect(lines[0]).toContain("agent notes, not user instructions");
			expect(lines.slice(1).map(l => JSON.parse(l))).toEqual([
				{ op:"PUT", source:"plan-child", call:"c1", addedCount:1, removedCount:0, added:["/hindsight/rounding/tie"], removed:[] },
				{ op:"REPLACE", source:"plan-child", call:"c2", addedCount:1, removedCount:1, added:["/hindsight/rounding/negative"], removed:["/hindsight/rounding/tie"] },
			]);
			expect(target.messages[1]).toBe(notice);
			expect(drain(target)).toBeUndefined();
			expect(target.localNotes).toEqual(unchanged);
			expect(target.initiated()).toBe(0);
		}
		expect(child.initiated()).toBe(0);
		expect(drain(other)).toBeUndefined();
		expect(other.journal).toEqual([]);
	} finally { for(const s of [main,child,sibling,other])detachBlogBroadcast(s.value); }
});

test("failed persistence leaves working-note notices pending; mixed historical and new batches preserve ordering", () => {
	const main = session("retain-main"), child = session("retain-child", "retain-main.jsonl");
	attachBlogBroadcast(main.value,false);attachBlogBroadcast(child.value,true);
	try{
		const added = Array.from({length:20},(_,i)=>"/hindsight/axis/value-"+i);
		queueBlogBroadcast("retain-main", {op:"append",id:1,source:"editor",q:"Historical note?",a:"Prior ordinary example"}, main.value);
		queueWorkNoteBroadcast(main.value, {call:"call-1",op:"REPLACE",added,removed:[]});
		child.fail(true);
		expect(drain(child)).toBeUndefined();
		expect(child.journal).toHaveLength(0);
		expect(child.messages).toHaveLength(1);
		child.fail(false);
		const output = drain(child,true);
		expect(output.messages).toHaveLength(3);
		expect(child.journal.map(m=>m.customType)).toEqual(["herdchestra-blog-broadcast","herdchestra-work-note-broadcast"]);
		const summary = JSON.parse(child.journal[1].content.split("\n")[1]);
		expect(summary.addedCount).toBe(20);
		expect(summary.added).toEqual(added.slice(0,16));
		expect(summary.removedCount).toBe(0);
		const parts = child.journal[1].content.split("\n").slice(1).map(l => JSON.parse(l));
		expect(parts.map(x => x.part)).toEqual([1, 2]);
		expect(parts.flatMap(x => x.added)).toEqual(added);
		expect(child.messages).toEqual(output.messages);
		expect(drain(child)).toBeUndefined();
		expect(child.initiated()).toBe(0);
	}finally{detachBlogBroadcast(main.value);detachBlogBroadcast(child.value);}
});

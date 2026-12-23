import { test, expect } from "bun:test";
import { projectTreeFeed, TREE_NOTICE, TREE_CURSOR } from "../../src/host/work-note-tree-feed.mjs";

function fixture(id = "reader", branch = []) {
	const flags = { cursorFailure: false, failPart: 0 };
	const manager = {
		getSessionId: () => id,
		getBranch: () => branch,
		appendCustomEntry: (customType, data) => {
			if (flags.cursorFailure) throw new Error("cursor write failed");
			branch.push({ type: "custom", customType, data });
		},
		appendMessage: message => {
			if (flags.failPart && part(message).part === flags.failPart) throw new Error("notice write failed");
			branch.push({ type: "message", message });
		},
	};
	return { manager, branch, flags };
}
const part = message => JSON.parse(message.content.slice(message.content.indexOf("\n") + 1));
const notices = branch => branch.filter(x => x.type === "message" && x.message.customType === TREE_NOTICE).map(x => part(x.message));
function store() {
	const events = [], state = { "/hindsight/month": { text:"month" }, "/hindsight/month/day": { text:"day" } };
	return {
		events, state, read: () => ({ revision: events.at(-1)?.revision ?? 0, state }),
		since: revision => events.filter(e => e.revision > revision),
	};
}
const event = (revision, added = [], removed = [], source = "author") => ({
	revision, submittedAt: 1000 + revision, source, call: "call-" + revision,
	notice: { op: "REPLACE", added, removed },
});
test("new subscription starts at latest snapshot; previous members get ordered complete changes", () => {
	const s = store(), f = fixture();
	const message = { role: "user", content: "Ordinary date formatting" };
	expect(projectTreeFeed(f.manager, [message], s).revision).toBe(0);
	const added = Array.from({ length: 41 }, (_, i) => "/hindsight/month/day-" + i);
	const removed = Array.from({ length: 18 }, (_, i) => "/hindsight/month/old-" + i);
	s.events.push(event(1, added, removed), event(2, [], [], "author"), event(3, ["/hindsight/month/own"], [], "reader"));
	const result = projectTreeFeed(f.manager, [message], s);
	expect(result.messages[0]).toBe(message);
	expect(result.revision).toBe(3);
	const n = notices(f.branch);
	expect(n.map(x => x.part)).toEqual([1, 2, 3, 1]);
	expect(n.flatMap(x => x.added)).toEqual(added);
	expect(n.flatMap(x => x.removed)).toEqual(removed);
	expect(n[0].sharedSnapshot).toBeUndefined();
	expect(n[2].sharedSnapshot).toBeUndefined();
	expect(n[3]).toMatchObject({revision:2,op:"REPLACE",added:[],removed:[]}); // a no-change replacement is still a causal boundary
	expect(n[3].sharedSnapshot).toEqual({ revision: 3, text: '\u0000\uFEFF{month/day: "day"}' });
	expect(n.slice(0,3).every(x => x.source === "author" && x.revision === 1 && x.submittedAt === 1001)).toBe(true);
	expect(n[3].submittedAt).toBe(1002);
	const count = f.branch.length;
	expect(projectTreeFeed(f.manager, result.messages, s).messages).toEqual(result.messages);
	expect(f.branch.length).toBe(count);
	const joining = fixture("late");
	const joined = projectTreeFeed(joining.manager, [], s);
	expect(joined.revision).toBe(3);
	expect(joined.messages).toHaveLength(1);
	expect(part(joined.messages[0])).toMatchObject({op:"SNAPSHOT", revision:3, sharedSnapshot:{revision:3}});
	expect(projectTreeFeed(joining.manager, joined.messages, s).messages).toEqual(joined.messages);
});
test("retry after a partly persisted event retains every part and consumes once", () => {
	const s = store(), f = fixture();
	projectTreeFeed(f.manager, [], s);
	s.events.push(event(1, Array.from({ length: 35 }, (_, i) => "/hindsight/calendar/date-" + i)));
	f.flags.failPart = 2;
	const partial = projectTreeFeed(f.manager, [], s);
	expect(partial.revision).toBe(0);
	expect(partial.error).toBeInstanceOf(Error);
	expect(notices(f.branch).map(x => x.part)).toEqual([1]);
	const restarted = fixture("reader", f.branch);
	const resumed = projectTreeFeed(restarted.manager, partial.messages, s);
	expect(resumed.revision).toBe(1);
	expect(resumed.messages.map(m => part(m).part)).toEqual([1, 2, 3]);
	expect(notices(f.branch).map(x => x.part)).toEqual([1, 2, 3]);
});
test("a failed cursor append does not duplicate committed messages after restart", () => {
	const s = store(), f = fixture();
	projectTreeFeed(f.manager, [], s);
	s.events.push(event(1, ["/hindsight/calendar/day"]));
	f.flags.cursorFailure = true;
	const partial = projectTreeFeed(f.manager, [], s);
	expect(partial.revision).toBe(0);
	expect(notices(f.branch)).toHaveLength(1);
	const restarted = fixture("reader", f.branch);
	const resumed = projectTreeFeed(restarted.manager, [], s);
	expect(resumed.messages).toEqual(partial.messages);
	expect(resumed.revision).toBe(1);
	expect(notices(f.branch)).toHaveLength(1);
	expect(f.branch.filter(x => x.customType === TREE_CURSOR).map(x => x.data.revision)).toEqual([0, 1]);
});

test("snapshot revision fences events committed between read and since", () => {
	const s = store(), f = fixture();
	projectTreeFeed(f.manager, [], s);
	s.events.push(event(1, ["/hindsight/month/one"]));
	const original = s.since;
	s.since = revision => {
		s.events.push(event(2, ["/hindsight/month/two"]));
		return original(revision);
	};
	expect(projectTreeFeed(f.manager, [], s).revision).toBe(1);
	expect(notices(f.branch).map(n => [n.revision, n.sharedSnapshot.revision])).toEqual([[1, 1]]);
	s.since = original;
	expect(projectTreeFeed(f.manager, [], s).revision).toBe(2);
	expect(notices(f.branch).map(n => [n.revision, n.sharedSnapshot.revision])).toEqual([[1, 1], [2, 2]]);
});

test("initial child feed starts from inherited revision rather than current head", () => {
	const s = store(), f = fixture();
	s.events.push(event(1, ["/hindsight/month/one"]), event(2, ["/hindsight/month/two"]));
	f.branch.push({type:"custom", customType:"herdchestra.work-notes-snapshot.v1", data:{kind:"fork",session:"reader",revision:1}});
	const result = projectTreeFeed(f.manager, [], s);
	expect(result.revision).toBe(2);
	expect(notices(f.branch).map(n => [n.revision, n.op])).toEqual([[2, "REPLACE"]]);
});
test("initial shared snapshot survives cursor failure without skipping intervening event", () => {
	const s = store(), f = fixture();
	s.events.push(event(1, ["/hindsight/month/one"]));
	f.flags.cursorFailure = true;
	const partial = projectTreeFeed(f.manager, [], s);
	expect(partial.revision).toBe(-1);
	expect(partial.messages.map(m => part(m).op)).toEqual(["SNAPSHOT"]);
	s.events.push(event(2, ["/hindsight/month/two"]));
	const restarted = fixture("reader", f.branch);
	const resumed = projectTreeFeed(restarted.manager, [], s);
	expect(resumed.revision).toBe(2);
	expect(resumed.messages.map(m => [part(m).revision, part(m).op])).toEqual([[1,"SNAPSHOT"],[2,"REPLACE"]]);
	const again = projectTreeFeed(restarted.manager, resumed.messages, s);
	expect(again.messages).toEqual(resumed.messages);
	expect(notices(f.branch)).toHaveLength(2);
});

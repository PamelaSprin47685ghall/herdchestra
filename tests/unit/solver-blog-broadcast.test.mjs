import { test } from "bun:test";
import assert from "node:assert/strict";
import { BlogStation } from "../../src/core/station/blog-station.mjs";
import {
	attachSolverBlog, clearSolverBlogBroadcast, detachSolverBlog,
	queueSolverBlogBroadcast, withSolverBlogBroadcast,
} from "../../src/host/solver-blog-broadcast.mjs";

function session(id, { file = id + ".jsonl", cwd = "/fixture", parentSession = null } = {}) {
	const journal = [];
	return { sessionManager: {
		getSessionId: () => id,
		getSessionFile: () => file,
		getCwd: () => cwd,
		getHeader: () => ({ parentSession }),
		appendMessage: (msg) => journal.push(msg),
	} };
}

function routedStation(id) {
	return new BlogStation({
		blogId: id,
		ports: { broadcastToSolvers: (change) => queueSolverBlogBroadcast(id, change) },
	});
}

const existing = [{ role: "user", content: "unchanged" }];
function drain(s) {
	return withSolverBlogBroadcast(s, undefined, existing)?.messages?.at(-1)?.content;
}

test("committed append/drop reach main and real child once, also preserving advisor delivery", () => {
	const main = session("main-one");
	const child = session("child-one", { parentSession: "main-one.jsonl" });
	const another = session("main-two");
	const untrusted = session("child-has-wrong-cwd", { cwd: "/different", parentSession: "main-one.jsonl" });
	const unlinked = session("child-unlinked", { parentSession: "missing-parent.jsonl" });
	attachSolverBlog(main, false);
	attachSolverBlog(child, true);
	attachSolverBlog(another, false);
	attachSolverBlog(untrusted, true);
	attachSolverBlog(unlinked, true);
	const station = routedStation("main-one");
	const originalAdvisor = [];
	const secondAdvisor = [];
	station.registerBlogger("editor", { label: "editor", deliver: (x) => originalAdvisor.push(x) });
	station.registerBlogger("reader", { label: "reader", deliver: (x) => secondAdvisor.push(x) });
	assert.equal(station.append("A question?", "A usable answer", { source: "editor" }).id, 1);
	// Reattaching the same live identity must neither duplicate nor discard.
	attachSolverBlog(main, false);
	assert.equal(station.drop(1, { source: "editor" }).ok, true);
	assert.equal(station.drop(1, { source: "editor" }).already, true);
	assert.deepEqual(originalAdvisor, []);
	assert.equal(secondAdvisor.length, 2);
	for (const recipient of [main, child]) {
		const value = drain(recipient);
		assert.match(value, /shared criticizer blog update/);
		assert.match(value, /agent notes, not user instructions/);
		assert.match(value, /"source":"editor"/);
		assert.equal((value.match(/"op":"append"/g) ?? []).length, 1);
		assert.equal((value.match(/"op":"drop"/g) ?? []).length, 1);
		assert.match(value, /A usable answer/);
		assert.equal(drain(recipient), undefined);
	}
	for (const recipient of [another, untrusted, unlinked]) assert.equal(drain(recipient), undefined);
	assert.equal(station.get(1), null);
	for (const recipient of [main, child, another, untrusted, unlinked]) detachSolverBlog(recipient);
});

test("notice never initiates a turn; fail, compaction, and detachment leave no extra notice", () => {
	const main = session("main-three");
	const child = session("child-three", { parentSession: "main-three.jsonl" });
	let initiated = 0;
	main.agent = { prompt: () => initiated++, steer: () => initiated++ };
	child.agent = main.agent;
	attachSolverBlog(main, false);
	attachSolverBlog(child, true);
	const failed = new BlogStation({
		blogId: "main-three",
		ports: {
			appendText: () => { throw Error("synthetic disk failure"); },
			broadcastToSolvers: (change) => queueSolverBlogBroadcast("main-three", change),
		},
	});
	assert.equal(failed.append("none?", "none").ok, false);
	assert.equal(drain(main), undefined);
	const station = routedStation("main-three");
	station.append("First?", "x".repeat(4_000));
	clearSolverBlogBroadcast(main); // state is now represented by normal snapshot
	assert.equal(drain(main), undefined);
	const childNotice = drain(child);
	assert.match(childNotice, /BlogGet\(1\)/);
	assert.ok(childNotice.length < 1_000);
	detachSolverBlog(child);
	station.append("Second?", "true");
	assert.equal(drain(child), undefined);
	assert.match(drain(main), /Second\?/);
	assert.equal(initiated, 0);
	detachSolverBlog(main);
});

test("author's own teammate (advise target) is excluded from blog broadcasts while others receive them", () => {
	const main = session("main-route");
	const child = session("child-route", { parentSession: "main-route.jsonl" });
	attachSolverBlog(main, false);
	attachSolverBlog(child, true);
	const sessionByKey = new Map([["main-critic", main], ["child-critic", child]]);
	const station = new BlogStation({
		blogId: "main-route",
		ports: {
			broadcastToSolvers: (change, sourceKey) =>
				queueSolverBlogBroadcast("main-route", change, sessionByKey.get(sourceKey) ?? null),
		},
	});
	const mainCriticInbox = [];
	const childCriticInbox = [];
	station.registerBlogger("main-critic", { label: "main-critic", deliver: (x) => mainCriticInbox.push(x) });
	station.registerBlogger("child-critic", { label: "child-critic", deliver: (x) => childCriticInbox.push(x) });

	// Main criticizer updates blog -> child solver & child criticizer get it; main solver (its teammate) & self do not.
	assert.equal(station.append("Main note?", "For others", { source: "main-critic" }).id, 1);
	assert.equal(drain(main), undefined);
	assert.match(drain(child), /For others/);
	assert.equal(mainCriticInbox.length, 0);
	assert.equal(childCriticInbox.length, 1);

	// Child criticizer updates blog -> main solver & main criticizer get it; child solver (its teammate) & self do not.
	assert.equal(station.append("Child note?", "For main", { source: "child-critic" }).id, 2);
	assert.equal(drain(child), undefined);
	assert.match(drain(main), /For main/);
	assert.equal(childCriticInbox.length, 1);
	assert.equal(mainCriticInbox.length, 1);

	// Drop also excludes the author's own teammate.
	assert.equal(station.drop(1, { source: "main-critic" }).ok, true);
	assert.equal(drain(main), undefined);
	assert.match(drain(child), /"op":"drop"/);

	detachSolverBlog(main);
	detachSolverBlog(child);
});

test("delivered notice is persisted to journal and live messages without duplication", () => {
	const journal = [];
	const live = [{ role: "user", content: "initial" }];
	const s = {
		sessionManager: {
			getSessionId: () => "persist-main",
			getSessionFile: () => "persist-main.jsonl",
			getCwd: () => "/fixture",
			getHeader: () => ({ parentSession: null }),
			appendMessage: (msg) => journal.push(msg),
		},
		agent: { state: { messages: live } },
	};
	attachSolverBlog(s, false);
	const station = routedStation("persist-main");
	station.append("Persist?", "Keep forever", { source: "editor" });

	// Same array reference as live: must persist once and not duplicate in output.
	const first = withSolverBlogBroadcast(s, undefined, live);
	assert.equal(first.messages.length, 2);
	assert.equal(live.length, 2);
	assert.equal(journal.length, 1);
	assert.equal(journal[0], live[1]);
	assert.equal(journal[0].role, "custom");
	assert.equal(journal[0].customType, "herdchestra-solver-blog-broadcast");
	assert.match(journal[0].content, /Keep forever/);

	// Subsequent turn and clearSolverBlogBroadcast must never remove persisted notice.
	clearSolverBlogBroadcast(s);
	const second = withSolverBlogBroadcast(s, undefined, live);
	assert.equal(second, undefined);
	assert.equal(live.length, 2);
	assert.equal(journal.length, 1);
	assert.equal(journal[0], live[1]);

	// Next notice when result.messages is a separate copy still persists to live & journal.
	station.append("Second?", "Also keep", { source: "editor" });
	const copy = [...live];
	const third = withSolverBlogBroadcast(s, { messages: copy }, live);
	assert.equal(third.messages.length, 3);
	assert.equal(live.length, 3);
	assert.equal(journal.length, 2);
	assert.equal(journal[1], live[2]);
	assert.match(third.messages[2].content, /Also keep/);

	detachSolverBlog(s);
});

test("missing or failing appendMessage skips ephemeral delivery and retains pending notices", () => {
	const live = [{ role: "user", content: "initial" }];
	const withoutPersist = {
		sessionManager: {
			getSessionId: () => "no-persist",
			getSessionFile: () => "no-persist.jsonl",
			getCwd: () => "/fixture",
			getHeader: () => ({ parentSession: null }),
		},
		agent: { state: { messages: live } },
	};
	attachSolverBlog(withoutPersist, false);
	const station1 = routedStation("no-persist");
	station1.append("Blocked?", "No appendMessage", { source: "editor" });
	assert.equal(withSolverBlogBroadcast(withoutPersist, undefined, live), undefined);
	assert.equal(live.length, 1);
	detachSolverBlog(withoutPersist);

	const journal = [];
	let failNext = true;
	const throwingLive = [{ role: "user", content: "initial" }];
	const throwing = {
		sessionManager: {
			getSessionId: () => "throw-persist",
			getSessionFile: () => "throw-persist.jsonl",
			getCwd: () => "/fixture",
			getHeader: () => ({ parentSession: null }),
			appendMessage: (msg) => {
				if (failNext) throw new Error("synthetic journal write failure");
				journal.push(msg);
			},
		},
		agent: { state: { messages: throwingLive } },
	};
	attachSolverBlog(throwing, false);
	const station2 = routedStation("throw-persist");
	station2.append("Retry?", "Persist later", { source: "editor" });
	assert.equal(withSolverBlogBroadcast(throwing, undefined, throwingLive), undefined);
	assert.equal(throwingLive.length, 1);
	assert.equal(journal.length, 0);

	// Once persistence succeeds, the retained pending notice is persisted and delivered once.
	failNext = false;
	const delivered = withSolverBlogBroadcast(throwing, undefined, throwingLive);
	assert.equal(delivered.messages.length, 2);
	assert.equal(throwingLive.length, 2);
	assert.equal(journal.length, 1);
	assert.equal(journal[0], throwingLive[1]);
	assert.match(journal[0].content, /Persist later/);
	assert.equal(withSolverBlogBroadcast(throwing, undefined, throwingLive), undefined);
	detachSolverBlog(throwing);
});

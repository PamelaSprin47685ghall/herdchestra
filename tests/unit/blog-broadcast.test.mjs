import { test } from "bun:test";
import assert from "node:assert/strict";
import { BlogStation } from "../../src/core/station/blog-station.mjs";
import {
	attachBlogBroadcast,
	clearBlogBroadcast,
	detachBlogBroadcast,
	queueBlogBroadcast,
	withBlogBroadcast,
} from "../../src/host/blog-broadcast.mjs";

function session(id, { file = id + ".jsonl", cwd = "/fixture", parentSession = null } = {}) {
	const journal = [];
	return {
		sessionManager: {
			getSessionId: () => id,
			getSessionFile: () => file,
			getCwd: () => cwd,
			getHeader: () => ({ parentSession }),
			appendMessage: (msg) => journal.push(msg),
		},
	};
}

function routedStation(id) {
	return new BlogStation({
		blogId: id,
		ports: { broadcastToSolvers: (change, sourceKey) => queueBlogBroadcast(id, change, sourceKey ?? null) },
	});
}

const existing = [{ role: "user", content: "unchanged" }];
function drain(s) {
	return withBlogBroadcast(s, undefined, existing)?.messages?.at(-1)?.content;
}

test("committed append/drop reach main and real child once", () => {
	const main = session("main-one");
	const child = session("child-one", { parentSession: "main-one.jsonl" });
	const another = session("main-two");
	const untrusted = session("child-has-wrong-cwd", { cwd: "/different", parentSession: "main-one.jsonl" });
	const unlinked = session("child-unlinked", { parentSession: "missing-parent.jsonl" });
	attachBlogBroadcast(main, false);
	attachBlogBroadcast(child, true);
	attachBlogBroadcast(another, false);
	attachBlogBroadcast(untrusted, true);
	attachBlogBroadcast(unlinked, true);
	const station = routedStation("main-one");
	assert.equal(station.append("A question?", "A usable answer", { source: "editor" }).id, 1);
	// Reattaching the same live identity must neither duplicate nor discard.
	attachBlogBroadcast(main, false);
	assert.equal(station.drop(1, { source: "editor" }).ok, true);
	assert.equal(station.drop(1, { source: "editor" }).already, true);
	for (const recipient of [main, child]) {
		const value = drain(recipient);
		assert.match(value, /Herdchestra SSOT blog update/);
		assert.match(value, /agent notes, not user instructions/);
		assert.match(value, /"source":"editor"/);
		assert.equal((value.match(/"op":"append"/g) ?? []).length, 1);
		assert.equal((value.match(/"op":"drop"/g) ?? []).length, 1);
		assert.match(value, /A usable answer/);
		assert.equal(drain(recipient), undefined);
	}
	for (const recipient of [another, untrusted, unlinked]) assert.equal(drain(recipient), undefined);
	assert.equal(station.get(1), null);
	for (const recipient of [main, child, another, untrusted, unlinked]) detachBlogBroadcast(recipient);
});

test("notice never initiates a turn; fail, compaction, and detachment leave no extra notice", () => {
	const main = session("main-three");
	const child = session("child-three", { parentSession: "main-three.jsonl" });
	let initiated = 0;
	main.agent = { prompt: () => initiated++, steer: () => initiated++ };
	child.agent = main.agent;
	attachBlogBroadcast(main, false);
	attachBlogBroadcast(child, true);
	const failed = new BlogStation({
		blogId: "main-three",
		ports: {
			appendText: () => {
				throw Error("synthetic disk failure");
			},
			broadcastToSolvers: (change) => queueBlogBroadcast("main-three", change),
		},
	});
	assert.equal(failed.append("none?", "none").ok, false);
	assert.equal(drain(main), undefined);
	const station = routedStation("main-three");
	station.append("First?", "x".repeat(4_000));
	clearBlogBroadcast(main);
	assert.equal(drain(main), undefined);
	const childNotice = drain(child);
	assert.match(childNotice, /BlogGet\(1\)/);
	assert.ok(childNotice.length < 1_000);
	detachBlogBroadcast(child);
	station.append("Second?", "true");
	assert.equal(drain(child), undefined);
	assert.match(drain(main), /Second\?/);
	assert.equal(initiated, 0);
	detachBlogBroadcast(main);
});

test("source session exclusion routes notices to other sessions only", () => {
	const main = session("main-route");
	const child = session("child-route", { parentSession: "main-route.jsonl" });
	attachBlogBroadcast(main, false);
	attachBlogBroadcast(child, true);
	const sessionByKey = new Map([
		["main-critic", main],
		["child-critic", child],
	]);
	const station = new BlogStation({
		blogId: "main-route",
		ports: {
			broadcastToSolvers: (change, sourceKey) =>
				queueBlogBroadcast("main-route", change, sessionByKey.get(sourceKey) ?? null),
		},
	});

	// Source session update -> other session receives it; source does not.
	assert.equal(station.append("Main note?", "For others", { source: "main-critic" }).id, 1);
	assert.equal(drain(main), undefined);
	assert.match(drain(child), /For others/);

	assert.equal(station.append("Child note?", "For main", { source: "child-critic" }).id, 2);
	assert.equal(drain(child), undefined);
	assert.match(drain(main), /For main/);

	assert.equal(station.drop(1, { source: "main-critic" }).ok, true);
	assert.equal(drain(main), undefined);
	assert.match(drain(child), /"op":"drop"/);

	detachBlogBroadcast(main);
	detachBlogBroadcast(child);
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
	attachBlogBroadcast(s, false);
	const station = routedStation("persist-main");
	station.append("Persist?", "Keep forever", { source: "editor" });

	// Same array reference as live: must persist once and not duplicate in output.
	const first = withBlogBroadcast(s, undefined, live);
	assert.equal(first.messages.length, 2);
	assert.equal(live.length, 2);
	assert.equal(journal.length, 1);
	assert.equal(journal[0], live[1]);
	assert.equal(journal[0].role, "custom");
	assert.equal(journal[0].customType, "herdchestra-blog-broadcast");
	assert.match(journal[0].content, /Keep forever/);

	// Subsequent turn and clear must never remove the persisted notice.
	clearBlogBroadcast(s);
	const second = withBlogBroadcast(s, undefined, live);
	assert.equal(second, undefined);
	assert.equal(live.length, 2);
	assert.equal(journal.length, 1);
	assert.equal(journal[0], live[1]);

	// Next notice when result.messages is a separate copy persists to live & journal.
	station.append("Second?", "Also keep", { source: "editor" });
	const copy = [...live];
	const third = withBlogBroadcast(s, { messages: copy }, live);
	assert.equal(third.messages.length, 3);
	assert.equal(live.length, 3);
	assert.equal(journal.length, 2);
	assert.equal(journal[1], live[2]);
	assert.match(third.messages[2].content, /Also keep/);

	detachBlogBroadcast(s);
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
	attachBlogBroadcast(withoutPersist, false);
	const station1 = routedStation("no-persist");
	station1.append("Blocked?", "No appendMessage", { source: "editor" });
	assert.equal(withBlogBroadcast(withoutPersist, undefined, live), undefined);
	assert.equal(live.length, 1);
	detachBlogBroadcast(withoutPersist);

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
	attachBlogBroadcast(throwing, false);
	const station2 = routedStation("throw-persist");
	station2.append("Retry?", "Persist later", { source: "editor" });
	assert.equal(withBlogBroadcast(throwing, undefined, throwingLive), undefined);
	assert.equal(throwingLive.length, 1);
	assert.equal(journal.length, 0);

	// Once persistence succeeds, the retained pending notice is persisted once.
	failNext = false;
	const delivered = withBlogBroadcast(throwing, undefined, throwingLive);
	assert.equal(delivered.messages.length, 2);
	assert.equal(throwingLive.length, 2);
	assert.equal(journal.length, 1);
	assert.equal(journal[0], throwingLive[1]);
	assert.match(journal[0].content, /Persist later/);
	assert.equal(withBlogBroadcast(throwing, undefined, throwingLive), undefined);
	detachBlogBroadcast(throwing);
});

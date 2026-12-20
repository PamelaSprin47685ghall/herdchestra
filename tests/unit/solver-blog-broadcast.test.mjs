import { test } from "bun:test";
import assert from "node:assert/strict";
import { BlogStation } from "../../src/core/station/blog-station.mjs";
import {
	attachSolverBlog, clearSolverBlogBroadcast, detachSolverBlog,
	queueSolverBlogBroadcast, withSolverBlogBroadcast,
} from "../../src/host/solver-blog-broadcast.mjs";

function session(id, { file = id + ".jsonl", cwd = "/fixture", parentSession = null } = {}) {
	return { sessionManager: {
		getSessionId: () => id,
		getSessionFile: () => file,
		getCwd: () => cwd,
		getHeader: () => ({ parentSession }),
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

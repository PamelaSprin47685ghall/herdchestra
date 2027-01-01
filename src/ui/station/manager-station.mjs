// ManagerStation: the synchronous aggregate root for machine-wide manager state.
//
// Ticket Station Method (AGENTS.md §2.1 & §3):
// - Pure synchronous methods: zero async/await, zero disk/network I/O.
// - Never imports BridgeStation or runtime/tickets modules.
// - Tracks connected instances, browser clients, snapshot barriers, operation tokens,
//   and known session/subagent paths for read-only transcript inspection.

import { trashIdle, validTrashCommand } from "../domain/session-trash.mjs";
import { compactModels, compactSnapshotPayload } from "../domain/snapshot.mjs";

const MAX_BARRIER_FRAMES = 4096;
const MAX_BARRIER_BYTES = 16 * 1024 * 1024;

export function createManagerStation({
	send,
	trashItems,
	projectItems = [],
	clearTimer = clearTimeout,
	schedule = setTimeout,
	now = Date.now,
} = {}) {
	if (typeof send !== "function") throw new TypeError("send is required");

	const agents = new Map();
	const clients = new Map();
	const bin = new Map(trashItems?.map(item => [item.id, item]));
	// Connected agents can retain a pre-deletion project catalog until their next hydration.
	const batches = new Map(projectItems.map(item => [item.id, item]));
	const removed = new Set([...bin.keys(), ...projectItems.flatMap(item => item.members.map(m => m.id))]);
	const launches = new Map();
	let movingProject;
	function blockers(cwd, members) {
		const names = [];
		if (launches.has(cwd)) names.push("正在新建对话");
		const ids = new Set(members.map(m => m.id));
		for (const agent of agents.values()) {
			if (cwdOf(agent) === cwd && !ids.has(agent.session?.id)) names.push(agent.session?.title || "未保存的对话");
		}
		for (const { id, title } of members) {
			const [agent] = owners(id);
			if (unavailable(id) || !idleOwner(id, agent) || agent?.snapshot?.draft?.text ||
				agent?.snapshot?.draft?.images?.length || agent?.snapshot?.draft?.texts?.length ||
				(agent && cwdOf(agent) !== cwd)) names.push(title);
		}
		return names;
	}
	const changing = new Set();
	const unavailable = id => changing.has(id) || removed.has(id);
	const owners = id => [...agents.values()].filter(agent => agent.session?.id === id);
	function idleOwner(id, agent) {
		return !opening.has(id) && ![...clients.values()].some(c => c.rename?.sessionId === id) &&
			(agent ? owners(id).length === 1 && agent.session?.id === id && agents.get(agent.instanceId) === agent &&
				!agent.busy && trashIdle(agent.snapshot) : !owners(id).length);
	}
	function sendTrash(client, change) {
		if (trashItems && client.ws.data.sessionId) say(client.ws, { type: "manager.trash", items: [...bin.values()],
			projects: [...batches.values()].map(({ id, title, cwd, members, expiresAt, token }) =>
				({ id, title, cwd, members, expiresAt, token })), ...change });
	}
	const knownSessionDirs = new Set();
	const knownSubagentFiles = new Set();
	const pending = new Map(); // sessionId -> Set<finish>
	const opening = new Map(); // sessionId -> Promise
	const launchPending = new Map(); // launchId -> Set<finish>
	let closed = false;
	let hadAgent = false;

	const say = (ws, frame) => {
		if (removed.size && Array.isArray(frame.sessions)) {
			frame = { ...frame, sessions: frame.sessions.filter(item => !removed.has(item?.id)) };
		}
		void send(ws, frame);
	};

	const result = (ws, requestId, ok, code, message) => {
		if (!requestId) return;
		say(ws, {
			type: "command.result",
			requestId,
			ok,
			...(code ? { code } : {}),
			...(message ? { message } : {}),
		});
	};

	const cwdOf = (agent) => agent?.session?.cwd;

	function compactFrame(frame) {
		if (!frame || typeof frame !== "object") return frame;
		if (frame.type === "snapshot") return compactSnapshotPayload(frame);
		if (frame.type === "meta.update" && Array.isArray(frame.models)) {
			return { ...frame, models: compactModels(frame.models) };
		}
		return frame;
	}

	function snapshotBusy(snapshot) {
		return (snapshot?.meta?.busy ?? snapshot?.streaming) === true;
	}

	function snapshotModel(snapshot) {
		return compactModels([snapshot?.meta?.model ?? snapshot?.model])[0];
	}

	function list() {
		return [...agents.values()].map(({ instanceId, pid, session, mode, capabilities, busy, model, modified }) => ({
			busy,
			instanceId,
			pid,
			session: session && {
				...session,
				...(model && { model }),
				modified,
			},
			mode,
			capabilities,
		}));
	}

	function rememberSessionDir(session) {
		if (typeof session?.sessionDir === "string" && session.sessionDir) {
			knownSessionDirs.add(session.sessionDir);
		}
	}

	function rememberSubagentsFromFrame(payload) {
		if (!payload || typeof payload !== "object") return;
		const items = Array.isArray(payload.subagents)
			? payload.subagents
			: payload.subagent
				? [payload.subagent]
				: [];
		for (const item of items) {
			if (typeof item?.sessionFile === "string" && item.sessionFile) {
				knownSubagentFiles.add(item.sessionFile);
			}
		}
	}

	function catalogOptions() {
		return { extraDirs: [...knownSessionDirs] };
	}

	function subagentAccessOptions() {
		return {
			allowedDirs: [...knownSessionDirs],
			allowedFiles: [...knownSubagentFiles],
		};
	}

	function publish() {
		const frame = { type: "manager.instances", instances: list() };
		for (const client of clients.values()) say(client.ws, frame);
	}

	function cancelSelection(client) {
		if (client.operation) {
			result(client.ws, client.operation.requestId, false, "selection_superseded");
			client.operation = null;
		}
		if (client.awaitingSelection) {
			clearTimer(client.awaitingSelection.timer);
			result(client.ws, client.awaitingSelection.requestId, false, "selection_superseded");
			client.awaitingSelection = null;
		}
		if (client.barrier) {
			clearTimer(client.barrier.timer);
			result(client.ws, client.barrier.requestId, false, "selection_superseded");
			client.barrier = null;
		}
	}

	function select(client, instanceId, requestId) {
		const agent = agents.get(instanceId);
		if (!agent || unavailable(agent.session?.id)) {
			result(client.ws, requestId, false, "instance_gone");
			return false;
		}
		cancelSelection(client);
		if (!agent.session?.id) {
			const waiting = { instanceId, requestId, generation: ++client.generation, timer: null };
			client.awaitingSelection = waiting;
			waiting.timer = schedule(() => {
				if (client.awaitingSelection !== waiting) return;
				client.awaitingSelection = null;
				result(client.ws, requestId, false, "snapshot_timeout");
			}, 15000);
			return true;
		}
		const previous = agents.get(client.selected);
		if (previous && previous !== agent) {
			say(previous.ws, { type: "manager.client_disconnected", clientId: client.id });
		}
		const generation = ++client.generation;
		client.historyRequests?.clear();
		const preview = client.preview;
		client.preview = null;
		client.detached = false;
		client.selected = instanceId;
		const barrier = {
			generation,
			requestId,
			frames: [],
			bytes: 0,
			timer: null,
			previousId: previous?.instanceId,
		};
		barrier.restore = () => {
			if (preview) {
				client.selected = null;
				client.preview = preview;
				return;
			}
			const fallback = agents.get(barrier.previousId);
			if (fallback && fallback.instanceId !== instanceId) select(client, fallback.instanceId);
			else {
				client.selected = null;
				say(client.ws, { type: "manager.instance_gone", instanceId });
			}
		};
		client.barrier = barrier;
		barrier.timer = schedule(() => {
			if (client.barrier !== barrier) return;
			client.barrier = null;
			result(client.ws, requestId, false, "snapshot_timeout");
			say(agent.ws, { type: "manager.client_disconnected", clientId: client.id });
			barrier.restore();
		}, 15000);
		say(client.ws, {
			type: "session.select",
			requestId,
			sessionId: agent.session?.id,
			instanceId: agent.instanceId,
		});
		say(agent.ws, { type: "manager.client_connected", clientId: client.id });
		say(agent.ws, { type: "manager.snapshot_request", clientId: client.id, generation });
		return true;
	}

	function openBrowser(ws) {
		const client = { id: ws.data.id, ws, selected: null, generation: 0 };
		clients.set(client.id, client);
		say(ws, { type: "manager.instances", instances: list() });
		sendTrash(client);
		const first = [...agents.values()].find(agent => !unavailable(agent.session?.id));
		if (first) select(client, first.instanceId);
		return client;
	}

	function disconnectBrowser(client) {
		if (client.rename) clearTimer(client.rename.timer);
		if (client.barrier) clearTimer(client.barrier.timer);
		if (client.awaitingSelection) clearTimer(client.awaitingSelection.timer);
		client.operation = null;
		clients.delete(client.id);
		const agent = agents.get(client.selected);
		if (agent) say(agent.ws, { type: "manager.client_disconnected", clientId: client.id });
	}

	function registerAgent(ws, frame) {
		const duplicate =
			ws.data.instanceId ||
			typeof frame.instanceId !== "string" ||
			!frame.instanceId ||
			agents.has(frame.instanceId);
		if (duplicate) {
			ws.close();
			return false;
		}
		hadAgent = true;
		ws.data.instanceId = frame.instanceId;
		const agent = {
			ws,
			instanceId: frame.instanceId,
			pid: frame.pid,
			session: frame.session,
			snapshot: compactFrame(frame.snapshot),
			busy: snapshotBusy(frame.snapshot),
			model: snapshotModel(frame.snapshot),
			launchId: frame.launchId,
			launchDirectories: frame.launchDirectories,
			mode: frame.mode,
			capabilities: frame.capabilities,
		};
		agents.set(agent.instanceId, agent);
		rememberSessionDir(agent.session);
		rememberSubagentsFromFrame(agent.snapshot);
		say(ws, { type: "manager.registered", instanceId: agent.instanceId });
		publish();
		for (const finish of pending.get(agent.session?.id) ?? []) finish(agent);
		if (agent.launchId) {
			for (const finish of launchPending.get(agent.launchId) ?? []) finish(agent);
		}
		for (const client of clients.values()) {
			if (!client.detached && !client.selected && !client.preview && !client.operation && !client.awaitingSelection) {
				select(client, agent.instanceId);
			}
		}
		return true;
	}

	function forwardFrame(agent, frame) {
		for (const client of clients.values()) {
			if (client.selected !== agent.instanceId) continue;
			if (!client.barrier) {
				say(client.ws, frame.frame);
				continue;
			}
			const barrier = client.barrier;
			const bytes = JSON.stringify(frame.frame).length;
			if (barrier.frames.length < MAX_BARRIER_FRAMES && barrier.bytes + bytes <= MAX_BARRIER_BYTES) {
				barrier.frames.push({ revision: frame.revision, frame: frame.frame });
				barrier.bytes += bytes;
				continue;
			}
			clearTimer(barrier.timer);
			result(client.ws, barrier.requestId, false, "snapshot_overflow");
			client.barrier = null;
			say(agent.ws, { type: "manager.client_disconnected", clientId: client.id });
			barrier.restore();
		}
	}

	function agentFrame(agent, frame) {
		const compacted = compactFrame(frame.frame);
		const normalized = compacted === frame.frame ? frame : { ...frame, frame: compacted };
		const payload = normalized.frame;
		if (payload.type === "snapshot") {
			agent.snapshot = payload;
			agent.busy = snapshotBusy(payload);
			if (payload.session && payload.session.id !== agent.session?.id) agent.modified = undefined;
			if (payload.session) agent.session = payload.session;
			// Selection and hydration can change the title or busy state. Only the
			// bridge's one-shot message notifications advance the live session.
			if (payload.userMessageCommitted === true || payload.replyCompleted === true) {
				agent.modified = new Date(now()).toISOString();
			}
			agent.model = snapshotModel(payload);
			rememberSubagentsFromFrame(payload);
			publish();
		} else if (payload.type === "meta.update") {
			const renamed = typeof payload.title === "string" && agent.session && agent.session.title !== payload.title;
			const busyChanged = typeof payload.busy === "boolean" && agent.busy !== payload.busy;
			const model = compactModels([payload.model])[0];
			const modelChanged = model && JSON.stringify(agent.model) !== JSON.stringify(model);
			if (modelChanged) agent.model = model;
			if (renamed) agent.session = { ...agent.session, title: payload.title };
			if (busyChanged) agent.busy = payload.busy;
			if (renamed || busyChanged || modelChanged) publish();
		} else if (payload.type === "subagent.update") {
			rememberSubagentsFromFrame(payload);
		}
		forwardFrame(agent, normalized);
	}

	// A rename targets a row, independently of the browser's selected session.
	// Only its matching acknowledgement may pass the selection barrier.
	function renameSession(client, { requestId, sessionId, title }) {
		const owner = [...agents.values()].find(item => item.session?.id === sessionId);
		const agent = owner ?? agents.get(client.selected) ?? agents.values().next().value;
		if (!agent) return result(client.ws, requestId, false, "instance_gone");
		if (client.rename) return result(client.ws, requestId, false, "rename_pending");
		const timer = schedule(() => {
			client.rename = null;
			result(client.ws, requestId, false, "rename_timeout");
		}, 25000);
		client.rename = { requestId, sessionId, agent, timer };
		say(agent.ws, { type: "manager.command", clientId: client.id, command: {
			type: "manager.rename_session", payload: { requestId, sessionId, title, archived: !owner },
		} });
	}

	// The live TUI is authoritative even after a local /add-dir or /remove-dir.
	// Share only the current read. Never use a previously observed directory list.
	function readWorkspace(agent) {
		const owners = id => [...agents.values()].filter(item => item.session?.id === id);
		const sessionId = agent.session?.id;
		if (closed || !sessionId || owners(sessionId).length !== 1 || agents.get(agent.instanceId) !== agent) return;
		if (agent.workspaceRead?.sessionId === sessionId) return agent.workspaceRead.promise;
		agent.workspaceRead?.finish();
		const requestId = crypto.randomUUID();
		const { promise, resolve } = Promise.withResolvers();
		const finish = directories => {
			if (agent.workspaceRead?.requestId !== requestId) return;
			clearTimer(agent.workspaceRead.timer);
			delete agent.workspaceRead;
			resolve(agent.session?.id === sessionId && owners(sessionId).length === 1 ? directories : undefined);
		};
		agent.workspaceRead = { sessionId, requestId, promise, finish, timer: schedule(finish, 5000) };
		say(agent.ws, { type: "manager.command", clientId: requestId, command: {
			type: "session.directories", payload: { action: "list", requestId, targetSessionId: sessionId },
		} });
		return promise;
	}

	function forgetRemovedRoots(agent, live) {
		if (live?.cwd !== agent.session?.cwd || !Array.isArray(live?.paths) ||
			agent.rootIdentities?.sessionId !== agent.session?.id || !agent.rootIdentities) return;
		const { roots } = agent.rootIdentities;
		for (const path of roots.keys()) if (path !== live.cwd && !live.paths.includes(path)) roots.delete(path);
	}

	function clientFrame(agent, frame) {
		if (frame.frame?.type === "command.result" && frame.frame.ok && frame.frame.directories) {
			forgetRemovedRoots(agent, frame.frame.directories);
		}
		const read = agent.workspaceRead;
		if (read && frame.clientId === read.requestId) {
			const reply = frame.frame;
			if (reply?.type === "command.result" && reply.requestId === read.requestId) {
				read.finish(reply.ok ? reply.directories : undefined);
			}
			return;
		}
		const client = clients.get(frame.clientId);
		const rename = client?.rename;
		if (rename?.agent === agent && frame.frame?.type === "command.result" && frame.frame.requestId === rename.requestId) {
			clearTimer(rename.timer);
			client.rename = null;
			if (frame.frame.ok && typeof frame.frame.title === "string") {
				for (const target of clients.values()) {
					say(target.ws, { type: "manager.session_renamed", id: rename.sessionId, title: frame.frame.title });
				}
			}
			say(client.ws, frame.frame);
			return;
		}
		if (client?.selected !== agent.instanceId) return;
		const payload = compactFrame(frame.frame);
		if (payload?.type === "snapshot") {
			const barrier = client.barrier;
			if (!barrier || frame.generation !== barrier.generation) return;
			clearTimer(barrier.timer);
			client.barrier = null;
			rememberSubagentsFromFrame(payload);
			say(client.ws, payload);
			const snapshotSeq =
				typeof payload.seq === "number"
					? payload.seq
					: typeof payload.payload?.seq === "number"
						? payload.payload.seq
						: null;
			for (const waiting of barrier.frames) {
				const pendingSeq = typeof waiting.frame?.seq === "number" ? waiting.frame.seq : null;
				if (snapshotSeq !== null && pendingSeq !== null) {
					if (pendingSeq > snapshotSeq) say(client.ws, waiting.frame);
				} else if (
					typeof frame.revision !== "number" ||
					typeof waiting.revision !== "number" ||
					waiting.revision > frame.revision
				) {
					say(client.ws, waiting.frame);
				}
			}
			result(client.ws, barrier.requestId, true);
			return;
		}
		if (client.barrier) return;
		if (payload?.type === "history.page") {
			const request = client.historyRequests?.get(payload.requestId);
			client.historyRequests?.delete(payload.requestId);
			if (
				!request ||
				request.generation !== client.generation ||
				request.sessionId !== agent.session?.id
			) {
				return;
			}
		}
		if (payload?.type === "command.result" && payload.ok === false) {
			client.historyRequests?.delete(payload.requestId);
		}
		say(client.ws, payload);
	}

	function agentUpdate(agent, frame) {
		if (frame.session && frame.session.id !== agent.session?.id) {
			agent.modified = undefined;
			agent.model = undefined;
		}
		agent.session = frame.session ?? agent.session;
		rememberSessionDir(agent.session);
		if (frame.snapshot) {
			const compacted = compactFrame(frame.snapshot);
			agent.snapshot = compacted;
			agent.busy = snapshotBusy(compacted);
			agent.model = snapshotModel(compacted);
			rememberSubagentsFromFrame(compacted);
		}
		publish();
		if (agent.session?.id) {
			for (const finish of pending.get(agent.session.id) ?? []) finish(agent);
		}
		for (const client of clients.values()) {
			const waiting = client.awaitingSelection;
			if (
				waiting?.instanceId === agent.instanceId &&
				waiting.generation === client.generation &&
				agent.session?.id
			) {
				clearTimer(waiting.timer);
				client.awaitingSelection = null;
				select(client, agent.instanceId, waiting.requestId);
			}
		}
	}

	function disconnectAgent(ws) {
		const agent = agents.get(ws.data.instanceId);
		if (!agent || agent.ws !== ws) return { idle: false };
		agent.workspaceRead?.finish();
		agents.delete(agent.instanceId);
		for (const client of clients.values()) {
			if (client.rename?.agent === agent) {
				clearTimer(client.rename.timer);
				result(client.ws, client.rename.requestId, false, "instance_gone");
				client.rename = null;
			}
			const waiting = client.awaitingSelection;
			if (waiting?.instanceId === agent.instanceId) {
				clearTimer(waiting.timer);
				result(client.ws, waiting.requestId, false, "instance_gone");
				client.awaitingSelection = null;
			}
			if (client.selected !== agent.instanceId) continue;
			if (agent.exitForTrash?.ready) client.detached = true;
			const barrier = client.barrier;
			if (barrier) {
				clearTimer(barrier.timer);
				result(client.ws, barrier.requestId, false, "instance_gone");
				client.barrier = null;
				barrier.restore();
			} else {
				client.selected = null;
				say(client.ws, { type: "manager.instance_gone", instanceId: agent.instanceId,
					...(agent.exitForTrash?.ready && { trashCwd: agent.session?.cwd }) });
			}
		}
		publish();
		return { idle: hadAgent && !agents.size };
	}

	function closeAll() {
		if (closed) return false;
		closed = true;
		for (const waits of pending.values()) for (const waiter of waits) waiter(null);
		pending.clear();
		for (const waits of launchPending.values()) for (const waiter of waits) waiter(null);
		launchPending.clear();
		for (const client of clients.values()) {
			if (client.rename) clearTimer(client.rename.timer);
			if (client.barrier) clearTimer(client.barrier.timer);
			if (client.awaitingSelection) clearTimer(client.awaitingSelection.timer);
			try {
				client.ws.close();
			} catch {
				// Ignore already-closed sockets.
			}
		}
		for (const agent of agents.values()) {
			agent.workspaceRead?.finish();
			try {
				agent.ws.close();
			} catch {
				// Ignore already-closed sockets.
			}
		}
		clients.clear();
		agents.clear();
		return true;
	}

	function waitForAgent(predicate, table, id, timeout = 15000) {
		const found = [...agents.values()].find(predicate);
		if (found) return Promise.resolve(found);
		return new Promise((done) => {
			let waiters = table.get(id);
			if (!waiters) {
				waiters = new Set();
				table.set(id, waiters);
			}
			let deadline = null;
			const finish = (agent) => {
				if (deadline !== null) clearTimer(deadline);
				waiters.delete(finish);
				if (!waiters.size) table.delete(id);
				done(agent);
			};
			waiters.add(finish);
			deadline = schedule(() => finish(null), timeout);
		});
	}

	function waitForSession(sessionId, timeout = 15000) {
		return waitForAgent((agent) => agent.session?.id === sessionId, pending, sessionId, timeout);
	}

	function waitForLaunch(launchId, timeout = 15000) {
		return waitForAgent((agent) => agent.launchId === launchId, launchPending, launchId, timeout);
	}

	return {
		list,
		catalogOptions,
		subagentAccessOptions,
		publish,
		unavailable,
		hasAgentWithCwd: cwd => [...agents.values()].some(agent => cwdOf(agent) === cwd),
		projectBusy: cwd => movingProject === cwd,
		launchStarted(cwd) { launches.set(cwd, (launches.get(cwd) ?? 0) + 1); },
		launchFinished(cwd) {
			const count = launches.get(cwd) - 1;
			if (count) launches.set(cwd, count);
			else launches.delete(cwd);
		},
		blockers,
		batches: () => [...batches.values()],
		reserveProject({ cwd, members }, deleting) {
			if (closed || movingProject || changing.size || launches.has(cwd) ||
				(deleting ? blockers(cwd, members).length : [...agents.values()].some(a => cwdOf(a) === cwd))) return;
			movingProject = cwd;
			for (const { id } of members) changing.add(id);
			return members.map(({ id }) => ({ id, agent: owners(id)[0] }));
		},
		finishProject(plans) {
			movingProject = undefined;
			for (const { id, agent } of plans) {
				changing.delete(id);
				if (agent) delete agent.exitForTrash;
			}
		},
		commitProject(action, item) {
			const { id, members } = item;
			if (action === "delete") batches.set(id, item);
			else batches.delete(id);
			for (const member of members) {
				if (action === "restore") removed.delete(member.id);
				else removed.add(member.id);
			}
			for (const client of clients.values()) {
				sendTrash(client, { action, projectId: id });
				if (action === "delete" && members.some(m => m.id === client.preview?.id)) {
					client.preview = null;
					client.detached = true;
					say(client.ws, { type: "manager.instance_gone", trashCwd: item.cwd });
				}
			}
		},
		onTrash(client, command, run) {
			const { requestId, sessionId: id, action, token } = command;
			if (!trashItems || !client.ws.data.sessionId || !validTrashCommand(command, bin.get(id), now())) {
				return result(client.ws, requestId, false, "trash_stale");
			}
			const agent = owners(id)[0];
			if (movingProject || changing.has(id) || (action === "delete" && removed.has(id)) || (agent && action !== "delete") || !idleOwner(id, agent)) {
				return result(client.ws, requestId, false, "trash_busy");
			}
			changing.add(id);
			return run({ id, action, token, requestId, agent, client, item: bin.get(id) });
		},
		onTrashExpiry(run) {
			if (movingProject) return;
			for (const { id, token, expiresAt } of bin.values()) {
				if (expiresAt > now() || changing.has(id) || !idleOwner(id)) continue;
				changing.add(id);
				return run({ id, action: "expire", token });
			}
		},
		canRecycle: ({ id, agent }) => !closed && idleOwner(id, agent),
		requestIdleExit({ id, agent }) {
			agent.exitForTrash = { id };
			say(agent.ws, { type: "manager.idle_exit", sessionId: id });
		},
		confirmIdleExit(agent, frame) {
			if (agent.exitForTrash?.id === frame.sessionId && frame.sessionId) agent.exitForTrash.ready = frame.ready === true;
		},
		waitingForExit: ({ agent }) => !closed && agent.exitForTrash?.ready !== false && agents.has(agent.instanceId),
		exitedForTrash: ({ id, agent }) => !closed && (!agent || (agent.exitForTrash?.ready && !agents.has(agent.instanceId))) &&
			idleOwner(id),
		commitTrash({ id, action }, item) {
			if (action === "delete") {
				bin.set(id, item);
				removed.add(id);
			} else {
				bin.delete(id);
				if (action === "restore") removed.delete(id);
			}
			for (const client of clients.values()) {
				if (action === "delete" && client.preview?.id === id) {
					client.preview = null;
					client.detached = true;
					say(client.ws, { type: "manager.instance_gone", trashCwd: item.cwd });
				}
				sendTrash(client, { action, id });
			}
		},
		finishTrash({ id, agent }) {
			if (agent) delete agent.exitForTrash;
			changing.delete(id);
		},
		projectsChanged() {
			for (const client of clients.values()) say(client.ws, { type: "manager.projects_changed" });
		},
		publishModelVisibility(visibility, recipient) {
			const frame = { type: "manager.model_visibility", ...visibility };
			if (recipient) say(recipient.ws, frame);
			else for (const client of clients.values()) say(client.ws, frame);
		},
		publishSessionList(list, recipient) {
			const frame = { type: "manager.session_list", ...list };
			if (recipient) say(recipient.ws, frame);
			else for (const client of clients.values()) say(client.ws, frame);
		},
		select,
		cancelSelection,
		openBrowser,
		disconnectBrowser,
		registerAgent,
		agentFrame,
		clientFrame,
		renameSession,
		agentUpdate,
		disconnectAgent,
		closeAll,
		waitForSession,
		waitForLaunch,
		readWorkspace,
		confirmWorkspaceRoot(agent, live, root, identity) {
			if (agents.get(agent.instanceId) !== agent || !agent.session?.id || agent.session.cwd !== live.cwd ||
				[...agents.values()].some(other => other !== agent && other.session?.id === agent.session.id)) return false;
			if (agent.rootIdentities?.sessionId !== agent.session.id) {
				agent.rootIdentities = { sessionId: agent.session.id, roots: new Map() };
			}
			const { roots } = agent.rootIdentities;
			forgetRemovedRoots(agent, live);
			if (!roots.has(root)) roots.set(root, identity);
			return roots.get(root) === identity;
		},

		clientById: (id) => clients.get(id),
		agentById: (instanceId) => agents.get(instanceId),
		agentBySessionId: (sessionId) =>
			[...agents.values()].find((agent) => agent.session?.id === sessionId) ?? null,
		agentCount: () => agents.size,
		firstAgent: (exceptId) =>
			[...agents.values()].find((candidate) => candidate.instanceId !== exceptId) ?? null,


		showSaved(client, operation, snapshot) {
			if (client.operation !== operation) return;
			client.operation = null;
			const { requestId } = operation;
			const live = [...agents.values()].find(agent => agent.session?.id === operation.sessionId);
			if (live) return select(client, live.instanceId, requestId);
			if (unavailable(operation.sessionId) || !snapshot || snapshot.session?.id !== operation.sessionId) {
				return result(client.ws, requestId, false, "history_unavailable", "无法读取历史记录，请刷新列表后重试。");
			}
			const previous = agents.get(client.selected);
			client.selected = null;
			client.historyRequests?.clear();
			client.detached = false;
			client.preview = snapshot.session;
			if (previous) say(previous.ws, { type: "manager.client_disconnected", clientId: client.id });
			say(client.ws, { type: "session.select", requestId, sessionId: client.preview.id });
			say(client.ws, snapshot);
			result(client.ws, requestId, true);
		},
		savedPage(client, preview, generation, requestId, page) {
			if (client.preview !== preview || generation !== client.generation || !clients.has(client.id)) return;
			if (!page?.ok) return result(client.ws, requestId, false, page?.code ?? "history_unavailable");
			say(client.ws, { type: "history.page", requestId, ...page });
		},
		ownsWorkspace(owner, agent) {
			return [...clients.values()].some(client => client.ws.data.sessionId === owner &&
				client.selected === agent.instanceId && !client.preview && !client.detached);
		},
		previewScope(owner, sessionId, cwd) {
			return [...clients.values()].find(client => client.ws.data.sessionId === owner &&
				client.preview?.id === sessionId && client.preview.cwd === cwd)?.preview;
		},
		beginOperation(client, requestId, sessionId) {
			cancelSelection(client);
			const generation = ++client.generation;
			client.operation = { requestId, sessionId };
			return { operation: client.operation, generation };
		},
		operationCurrent: (client, operation) => client.operation === operation,
		releaseOperation(client, operation) {
			if (client.operation !== operation) return false;
			client.operation = null;
			return true;
		},
		registered: (client) => clients.get(client.id) === client,
		generationOf: (client) => client.generation,

		openingFor: (sessionId) => opening.get(sessionId) ?? null,
		trackOpening(sessionId, task) {
			opening.set(sessionId, task);
			task
				.finally(() => {
					if (opening.get(sessionId) === task) opening.delete(sessionId);
				})
				.catch(() => {});
			return task;
		},

		result(client, requestId, ok, code, message) {
			result(client.ws, requestId, ok, code, message);
		},
		noteHistoryRequest(client, requestId, agent) {
			client.historyRequests ??= new Map();
			client.historyRequests.clear();
			client.historyRequests.set(requestId, {
				generation: client.generation,
				sessionId: agent.session?.id,
			});
		},
		sendCommand(agent, client, command) {
			say(agent.ws, { type: "manager.command", clientId: client.id, command });
		},
		shutdown(agent, requestId) {
			say(agent.ws, { type: "manager.shutdown", requestId });
		},
		shutdownAll(requestId) {
			const count = agents.size;
			for (const agent of agents.values()) {
				say(agent.ws, { type: "manager.shutdown", requestId });
			}
			return count;
		},
		moveClients(fromId, toId) {
			if (!toId) return;
			for (const client of clients.values()) {
				if (client.selected === fromId) select(client, toId);
			}
		},
	};
}

// A manager in a separate mount namespace must never create a local agent
// or export its own launch credentials. Only a running agent tmux may start OMP.
import { constants } from "node:fs";
import { access, realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { filePolicy, permittedRoot } from "./file-policy.mjs";

export function createIsolatedLaunch(env, run) {
	const socket = env.HERD_OMP_AGENT_SOCKET;
	const tmux = env.HERD_OMP_AGENT_TMUX;
	if (socket == null && tmux == null) return null;
	const policy = filePolicy(env);
	if (!socket || !tmux || !isAbsolute(socket) || !isAbsolute(tmux) || !policy) {
		throw new Error("隔离启动配置不完整，已拒绝在管理器内启动 OMP。");
	}
	return async function launch(plan) {
		const { cwd, tmuxSession, args } = plan;
		if (!permittedRoot(policy.roots, cwd) || await realpath(cwd) !== cwd) {
			throw new Error("会话目录不在获准的工作区内。");
		}
		await access(cwd, constants.R_OK | constants.X_OK);
		// -N prohibits starting a fallback server, -E keeps the agent's environment.
		const result = await run("tmux", ["-N", "-S", tmux, "new-session", "-E", ...args.slice(1)]);
		if (result.code !== 0) throw new Error("无法连接隔离的 OMP 运行环境，请稍后重试。");
		return { tmuxSession };
	};
}

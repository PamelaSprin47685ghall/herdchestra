import { constants } from "node:fs";
import { access, readFile, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

// Never offer virtual device/process files or the manager's own private state.
// Apply the same rule to direct paths, search and recursive archives.
const privatePaths = ["/proc", "/dev", "/sys", join(homedir(), ".omp/herd-omp-ui"),
	join(process.env.XDG_RUNTIME_DIR || join(homedir(), ".omp/run"), "herd-omp-ui")];

export function browsable(path) {
	return !privatePaths.some(root => path === root || path.startsWith(root + "/"));
}

export async function fileLocations(home) {
	const candidates = new Set();
	// Read only the mount point field in this process's mount namespace.
	if (process.platform === "linux") {
		const mounts = await readFile("/proc/self/mountinfo", "utf8").catch(() => "");
		for (const line of mounts.split("\n")) {
			const path = line.split(" ", 6)[4]?.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
			if (path && path !== "/" && path !== home && browsable(path)) candidates.add(path);
		}
	} else {
		for (const name of await readdir("/Volumes").catch(() => [])) candidates.add(join("/Volumes", name));
	}
	const mounts = await Promise.all([...candidates].slice(0, 128).map(async path => {
		try {
			if (await realpath(path) !== path || !(await stat(path)).isDirectory()) return;
			await access(path, constants.R_OK | constants.X_OK);
			return path;
		} catch { return; }
	}));
	return { home, mounts: mounts.filter(Boolean).sort() };
}

// Manager-owned system tray: one icon while this process leads the Web manager.
// The desktop adapter is injected so tests never touch a real desktop session.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

function defaultOpenUrl(url) {
	const [command, args] =
		process.platform === "darwin"
			? ["open", [url]]
			: process.platform === "win32"
				? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]]
				: ["xdg-open", [url]];
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { detached: true, stdio: "ignore" });
		child.once("error", reject);
		child.once("spawn", () => { child.unref(); resolve(); });
	});
}

async function writePairRedirect(destination) {
	const file = join(tmpdir(), `herd-pair-${randomBytes(12).toString("hex")}.html`);
	const escaped = destination.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
	const html = `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta http-equiv="refresh" content="0;url=${escaped}"><script>location.replace(${JSON.stringify(destination)});</script>`;
	await writeFile(file, html, { mode: 0o600, flag: "wx" });
	const timer = setTimeout(() => { void unlink(file).catch(() => {}); }, 15_000);
	timer.unref?.();
	return pathToFileURL(file).href;
}

// A desktop can lose its tray without the manager noticing: the tray binary
// crashes, the panel restarts, or the session logs out and back in. Retry until
// stop(), so a long-lived manager does not stay without an icon.
const RETRY_DELAYS_MS = [5_000, 15_000, 60_000];

export function createManagerTray({ url, resolveUrl, issuePairPin, adapter, openUrl = defaultOpenUrl, onQuit, diagnostics, cloud, lan, retryDelaysMs = RETRY_DELAYS_MS } = {}) {
	const targetUrl = () => `${new URL(typeof resolveUrl === "function" ? resolveUrl() : url).origin}/`;
	let handle = null;
	let starting = null;
	let generation = 0;
	let retryTimer = null;
	let failures = 0;

	function scheduleRetry(currentGeneration) {
		if (generation !== currentGeneration || retryTimer || !retryDelaysMs.length) return;
		const delay = retryDelaysMs[Math.min(failures, retryDelaysMs.length - 1)];
		failures += 1;
		retryTimer = setTimeout(() => {
			retryTimer = null;
			if (generation === currentGeneration) void start();
		}, delay);
		retryTimer.unref?.();
	}

	function record(label, error) {
		const safe = new Error(String(error?.message ?? error)
			.replace(/([?&]token=|Bearer\s+)[^\s&#]+/gi, "$1[redacted]")
			.replace(/\b\d{9}\b/g, "[redacted]"));
		try {
			diagnostics?.record?.(label, safe);
		} catch {
			// Diagnostics must never take the host down.
		}
	}

	function open() {
		if (!handle) return;
		try {
			const target = targetUrl();
			const pin = typeof issuePairPin === "function" ? issuePairPin() : null;
			const next = pin ? writePairRedirect(`${target}#pair=${pin}`) : Promise.resolve(target);
			Promise.resolve(next).then((dest) => openUrl(dest)).catch((error) => record("tray-open", error));
		} catch (error) {
			record("tray-open", error);
		}
	}

	function quit() {
		if (!handle) return;
		try {
			Promise.resolve(onQuit?.()).catch((error) => record("tray-quit", error));
		} catch (error) {
			record("tray-quit", error);
		}
	}

	function changeCloud(enabled) {
		if (!handle) return;
		try {
			cloud.setEnabled(enabled);
		} catch (error) {
			record("tray-cloud", error);
		}
	}

	function changeLan(enabled) {
		if (!handle) return;
		try {
			lan.setEnabled(enabled);
		} catch (error) {
			record("tray-lan", error);
		}
	}

	async function start() {
		if (handle) return;
		if (starting) return starting;
		const currentGeneration = generation;
		starting = (async () => {
			let created = null;
			try {
				created = await adapter.create({
					tooltip: "Herdchestra Web",
					onClick: open,
					...(cloud ? { cloud, onCloud: changeCloud } : {}),
					...(lan ? { lan: { snapshot: lan.state, subscribe: lan.subscribe }, onLan: changeLan } : {}),
					...(typeof onQuit === "function" ? { onQuit: quit } : {}),
					onClose: (code) => {
						// stop() clears handle first, so only an unexpected exit reaches here.
						if (!created || handle !== created) return;
						handle = null;
						record("tray-exit", new Error(`System tray exited (code=${code ?? "unknown"})`));
						scheduleRetry(currentGeneration);
					},
				});
				if (generation !== currentGeneration) {
					await adapter.destroy(created);
				} else {
					handle = created;
					failures = 0;
				}
			} catch (error) {
				record("tray-start", error);
				scheduleRetry(currentGeneration);
			} finally {
				starting = null;
			}
		})();
		return starting;
	}

	async function stop() {
		generation++;
		clearTimeout(retryTimer);
		retryTimer = null;
		// Do not wait for an in-flight create: the generation check in start()
		// destroys the late handle as soon as create settles, and a leader that
		// is shutting down must not hang on a stuck desktop adapter.
		const current = handle;
		handle = null;
		if (!current) return;
		try {
			await adapter.destroy(current);
		} catch (error) {
			record("tray-stop", error);
		}
	}

	return {
		start,
		stop,
		get visible() {
			return handle !== null;
		},
	};
}

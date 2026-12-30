export const NETWORK_SAMPLES = 10;
export const SAMPLE_TIMEOUT = 6000;

export type NetworkResult = { at: number; samples: (number | null)[] };

export function summarizeNetwork(samples: NetworkResult["samples"]) {
	const times = samples.filter((n): n is number => n !== null);
	const changes: number[] = [];
	for (let i = 1; i < samples.length; i++) {
		const previous = samples[i - 1];
		const current = samples[i];
		if (previous !== null && current !== null) changes.push(Math.abs(current - previous));
	}
	const mean = (values: number[]) =>
		values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length) : null;
	return {
		average: mean(times), jitter: mean(changes), slowest: times.length ? Math.max(...times) : null,
		failed: samples.length - times.length,
	};
}

export function parseNetworkResult(value: string | null): NetworkResult | null {
	try {
		const result = JSON.parse(value || "null");
		if (!Number.isSafeInteger(result?.at) || !Array.isArray(result.samples) || result.samples.length !== NETWORK_SAMPLES ||
			!result.samples.every((n: unknown) => n === null || (typeof n === "number" && Number.isFinite(n) && n >= 0))) return null;
		return result;
	} catch { return null; }
}

// Same-origin, unique URLs avoid reusing a cached response. Do not follow an
// expired Access session to an identity provider and time its login page.
export async function measureHealth(signal: AbortSignal, request: typeof fetch = fetch): Promise<number | null> {
	const controller = new AbortController();
	const cancel = () => controller.abort();
	if (signal.aborted) return null;
	signal.addEventListener("abort", cancel, { once: true });
	const timeout = setTimeout(cancel, SAMPLE_TIMEOUT);
	try {
		const url = "/api/health?probe=" + crypto.getRandomValues(new Uint32Array(3)).join("-");
		const start = performance.now();
		const response = await request(url, { cache: "no-store", redirect: "error", signal: controller.signal });
		if (!response.ok || response.headers.get("cf-cache-status") === "HIT") return null;
		const health = await response.json();
		const elapsed = performance.now() - start;
		return !controller.signal.aborted && elapsed < SAMPLE_TIMEOUT && health?.ok === true && health.service === "herd-omp-ui-manager"
			? Math.round(elapsed) : null;
	} catch {
		return null;
	} finally {
		clearTimeout(timeout);
		signal.removeEventListener("abort", cancel);
	}
}

export function trackSocketConnections() {
	let handshake: number | null = null;
	let reconnected: number[] = [];
	function trim(now: number) {
		reconnected = reconnected.filter(at => now - at < 3600000);
	}
	return {
		opened(elapsed: number, now = Date.now()) {
			trim(now);
			if (handshake !== null) reconnected.push(now);
			handshake = Math.round(elapsed);
		},
		read(now = Date.now()) {
			trim(now);
			return { handshake, reconnects: reconnected.length };
		},
	};
}

const pinLabel = /^\d{9}\./;

// For copy and login guidance only. The server still authenticates every request.
export function isPinAddress({ protocol, hostname }: Pick<URL, "protocol" | "hostname">) {
	return protocol === "https:" && pinLabel.test(hostname);
}

export function diagnosticHost(host: string) {
	// The nine-digit subdomain identifies a private workbench. Never copy it into a diagnostic report.
	return host.replace(pinLabel, "***.");
}

export function watchNetworkSocket(socket: { connected: boolean; send(data: string): void }) {
	const announce = (visible: boolean) => {
		if (socket.connected) {
			socket.send(JSON.stringify({ type: "network.visibility", visible }));
		}
	};
	const update = () => announce(!document.hidden);
	const hide = () => announce(false);
	document.addEventListener("visibilitychange", update);
	window.addEventListener("pagehide", hide);
	window.addEventListener("pageshow", update);
	update();
	return () => {
		document.removeEventListener("visibilitychange", update);
		window.removeEventListener("pagehide", hide);
		window.removeEventListener("pageshow", update);
	};
}

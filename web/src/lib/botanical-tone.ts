import type { ConnectionState } from "../protocol/client";

/**
 * Restrained Kami-paper botanical semantic tones:
 * - green:  healthy / running / normal active
 * - yellow: idle / ordinary / calmly settled
 * - orange: attention needed (waiting for input, starting, reconnecting, queued)
 * - red:    error / failed / disconnected
 */
export type BotanicalTone = "green" | "yellow" | "orange" | "red";

export function resolveSessionTone({
	isLive,
	isActive,
	isStarting = false,
	connection = "connected",
	hasPendingInteraction = false,
	hasError = false,
	hasFailedSubagent = false,
}: {
	isLive: boolean;
	isActive: boolean;
	isStarting?: boolean;
	connection?: ConnectionState;
	hasPendingInteraction?: boolean;
	hasError?: boolean;
	hasFailedSubagent?: boolean;
}): BotanicalTone {
	if (isActive && (hasError || connection === "offline" || connection === "unauthorized")) {
		return "red";
	}
	if (isStarting) return "orange";
	if (
		isActive &&
		(hasPendingInteraction ||
			hasFailedSubagent ||
			connection === "connecting" ||
			connection === "reconnecting")
	) {
		return "orange";
	}
	if (isLive) return "green";
	return "yellow";
}

export function resolveComposerTone({
	connected,
	connection,
	disabled = false,
	busy = false,
	hasPendingInteraction = false,
	hasQueue = false,
	hasError = false,
}: {
	connected?: boolean;
	connection?: ConnectionState;
	disabled?: boolean;
	busy?: boolean;
	hasPendingInteraction?: boolean;
	hasQueue?: boolean;
	hasError?: boolean;
}): BotanicalTone {
	if (hasError) return "red";
	if (connection === "offline" || connection === "unauthorized") {
		return disabled ? "orange" : "red";
	}
	if (connection === "connecting" || connection === "reconnecting") return "orange";
	if (connected === false && !disabled) return "red";
	if (disabled || hasPendingInteraction || hasQueue) return "orange";
	if (busy) return "green";
	return "yellow";
}

export function resolveStepsTone({
	running,
	hasError = false,
	hasWaiting = false,
}: {
	running: boolean;
	hasError?: boolean;
	hasWaiting?: boolean;
}): BotanicalTone {
	if (hasError) return "red";
	if (hasWaiting) return "orange";
	if (running) return "green";
	return "yellow";
}

export function resolveToolTone({
	status,
	isError = false,
	kind,
}: {
	status: string;
	isError?: boolean;
	kind?: string;
}): BotanicalTone {
	if (isError || status === "failed" || status === "error") return "red";
	if (kind === "ask" && status === "running") return "orange";
	if (status === "running") return "green";
	if (kind === "edit" || kind === "write") return "green";
	return "yellow";
}

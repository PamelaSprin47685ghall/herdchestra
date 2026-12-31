import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { cachedOffer } from "../domain/history-prediction.mjs";

const RETRY_DELAY_MS = 5 * 60_000;
const digest = parts => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

export function offerPath(file, sessionId, replyId) {
	return join(dirname(file), ".herd-prediction-" + digest([sessionId, replyId]));
}

async function read(path) {
	let file;
	try {
		file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const stat = await file.stat();
		if (!stat.isFile() || stat.size > 4096) throw new Error("invalid_prediction_cache");
		const raw = await file.readFile("utf8");
		return { value: raw ? JSON.parse(raw) : undefined, modified: stat.mtimeMs };
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	} finally {
		await file?.close();
	}
}

// The original file stores successful suggestions across all models. Legacy
// null and empty files predate versioned attempts and do not veto a new one.
export async function readOffer(path) {
	return cachedOffer((await read(path))?.value);
}

// Each scope gets an exclusive first attempt and at most one delayed retry.
// A null result is a definite decline. An empty claim means in progress or
// interrupted; false means the transport failed. A crash cannot spin retries.
export async function generateOnce(path, { model, effort, systemPrompt }, run) {
	const scope = digest([model.provider, model.id, effort ?? "auto", systemPrompt]);
	const first = path + "." + scope;
	const prior = await read(first);
	if (prior && (prior.value === null || Date.now() - prior.modified < RETRY_DELAY_MS)) return null;
	const claim = prior ? first + ".retry" : first;
	let file;
	try {
		file = await open(claim, "wx", 0o600);
	} catch (error) {
		if (error.code !== "EEXIST") throw error;
		return readOffer(path);
	}
	let result;
	try {
		// A concurrent opener may have published between the lookup and claim.
		const existing = await readOffer(path);
		if (existing) return existing;
		result = await run();
		if (typeof result === "string" && !cachedOffer(result)) result = false;
		await file.writeFile(JSON.stringify(result ?? null));
	} finally {
		await file.close();
	}
	// Only a positive result replaces the legacy file, and only once complete.
	if (result) await rename(claim, path);
	return result || null;
}

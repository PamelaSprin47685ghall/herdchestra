import { isRealUser } from "../../shared/transcript-groups.mjs";

export function cleanSessionTitle(value) {
	return typeof value === "string" ? value.replace(/[\s\p{Cc}]+/gu, " ").trim() : "";
}

// Display fallback only. OMP may still generate a better title, and an explicit
// rename must retain its native "user" source across resumes.
export function suggestedTitle(message) {
	if (!isRealUser(message)) return "";
	const content = message.content;
	const text = Array.isArray(content)
		? content.filter(part => part?.type === "text" && typeof part.text === "string").map(part => part.text).join(" ")
		: content;
	const title = cleanSessionTitle(text);
	if (!title || /^\/[\w-]+(?:\s|$)/.test(title)) return "";
	const chars = Array.from(title.slice(0, 122));
	return chars.length > 60 ? chars.slice(0, 59).join("") + "…" : title;
}

export function branchTitle(entries) {
	for (const entry of entries ?? []) {
		if (entry?.type !== "message") continue;
		const title = suggestedTitle(entry.message);
		if (title) return title;
	}
	return null;
}

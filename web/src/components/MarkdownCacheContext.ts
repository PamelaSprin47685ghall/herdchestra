import { createContext } from "react";
import type { MarkdownCache } from "../lib/markdown-cache";

// The conversation owns the cache, but only the lazy renderer imports the parser.
export function createCacheScope() {
	let cache: MarkdownCache | undefined;
	return (Cache: typeof MarkdownCache) => cache ??= new Cache();
}

export const MarkdownCacheContext = createContext<ReturnType<typeof createCacheScope> | null>(null);

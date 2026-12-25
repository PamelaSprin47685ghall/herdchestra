import { usePreferences } from "../../hooks/use-preferences";
import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { requestHighlight, type HighlightResult } from "../../lib/code-highlight";
import { BAND_LINES, codeMode, lineBands } from "../../lib/code-window";
import { CopyActionButton } from "./CopyAction";

const darkListeners = new Set<() => void>();
let darkSnapshot = false;
let darkObserver: MutationObserver | null = null;

function readDark(): boolean {
	if (typeof document === "undefined") return false;
	darkSnapshot = document.documentElement.classList.contains("dark");
	return darkSnapshot;
}

function subscribeDark(callback: () => void): () => void {
	if (typeof document === "undefined") return () => {};
	darkListeners.add(callback);
	if (!darkObserver) {
		darkObserver = new MutationObserver(() => {
			readDark();
			for (const listener of darkListeners) listener();
		});
		darkObserver.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ["class"],
		});
	}
	return () => {
		darkListeners.delete(callback);
		if (darkListeners.size === 0) {
			darkObserver?.disconnect();
			darkObserver = null;
		}
	};
}

export function useIsDark(): boolean {
	return useSyncExternalStore(subscribeDark, readDark, () => false);
}

/**
 * Single unified Clearlooks + Content-Blue code renderer shared across Markdown
 * code blocks, tool outputs (read/write/eval), and artifact previews.
 * Pass `embedded` when already inside a `.tool-card` frame so it renders flush
 * without nesting a second card or duplicating the tool header.
 */
export const CodeFrame = memo(function CodeFrame({
	code,
	lang = "text",
	header,
	streaming = false,
	embedded = false,
	maxHeightClass = "",
	className = "",
}: {
	code: string;
	lang?: string;
	header?: ReactNode;
	streaming?: boolean;
	embedded?: boolean;
	maxHeightClass?: string;
	className?: string;
}) {
	const { wrap, numbers } = usePreferences();
	const host = useRef<HTMLDivElement>(null);
	const [highlight, setHighlight] = useState<{ code: string; lang: string; result: HighlightResult } | null>(null);
	useEffect(() => {
		const node = host.current;
		if (!node || streaming || !code) return;
		const mode = codeMode(code);
		if (mode === "plain") return;
		const start = () => requestHighlight(code, lang || "text", mode === "bands",
			(result) => setHighlight({ code, lang, result }));
		if (typeof IntersectionObserver === "undefined") return start();
		let cancel: (() => void) | undefined;
		let disposed = false;
		const observer = new IntersectionObserver(([entry]) => {
			if (disposed || !entry.isIntersecting) return;
			observer.disconnect();
			cancel = start();
		}, { root: node.closest('[data-slot="turn-page-stage"]'), rootMargin: "500px 0px" });
		observer.observe(node);
		return () => {
			disposed = true;
			observer.disconnect();
			cancel?.();
		};
	}, [code, lang, streaming]);

	// Both palettes are present in the worker output. CSS handles theme changes
	// without re-tokenizing, and late responses cannot replace a newer revision.
	const result = !streaming && highlight?.code === code && highlight.lang === lang ? highlight.result : null;
	const codeBody = (
		<div data-slot="code-content" data-wrap={wrap || undefined} data-numbers={numbers || undefined} ref={host} className="px-3.5 py-2.5 text-xs leading-relaxed [&_code]:font-mono [&_pre]:m-0 [&_pre]:!bg-transparent [&_pre]:p-0">
			{typeof result === "string" ? <div dangerouslySetInnerHTML={{ __html: result }} />
				: result || numbers ? <BandedCode code={code} html={result} numbers={numbers} />
				: <pre className="text-foreground whitespace-pre"><code>{code}</code></pre>}
		</div>
	);

	const scrollClass = maxHeightClass ? `${maxHeightClass} overflow-auto` : "overflow-x-auto";

	if (embedded) {
		return <div className={`${className} ${scrollClass}`}>{codeBody}</div>;
	}

	return (
		<div className={`clearlooks-subframe overflow-clip ${className}`}>
			<div className="clearlooks-bar clearlooks-code-bar flex items-center gap-2 border-b px-3 py-1.5 text-xs">
				<div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
					{header ?? <span className="truncate font-mono font-medium">{lang || "text"}</span>}
				</div>
				<CopyActionButton text={code} ariaTarget="代码" />
			</div>
			<div className={`clearlooks-well ${scrollClass}`}>{codeBody}</div>
		</div>
	);
});

function BandedCode({ code, html, numbers }: { code: string; html: string[] | null; numbers: boolean }) {
	const source = useMemo(() => lineBands(code), [code]);
	const host = useRef<HTMLPreElement>(null);
	const [visible, setVisible] = useState(() => new Set<number>());
	useEffect(() => {
		const pre = host.current;
		if (!pre || typeof IntersectionObserver === "undefined") return;
		const observer = new IntersectionObserver((entries) => {
			setVisible((previous) => {
				const next = new Set(previous);
				for (const entry of entries) {
					const index = Number((entry.target as HTMLElement).dataset.band);
					if (entry.isIntersecting) next.add(index);
					else next.delete(index);
				}
				return next;
			});
		}, { root: pre.closest('[data-slot="turn-page-stage"]'), rootMargin: "400px 0px" });
		for (const band of pre.querySelectorAll("[data-band]")) observer.observe(band);
		return () => observer.disconnect();
	}, [source]);

	return (
		<pre ref={host} className="shiki whitespace-pre"><code>{source.map((text, index) =>
			<CodeBand key={index} index={index} text={text} numbered={numbers && visible.has(index)} html={visible.has(index) ? html?.[index] : undefined} />,
		)}</code></pre>
	);
}

// Preserve tokens and text selections in bands that stay visible across a scroll.
const CodeBand = memo(function CodeBand({ index, text, html, numbered }: {
	index: number; text: string; html?: string; numbered: boolean;
}) {
	// Each visible band starts at its source offset, even when earlier bands
	// have been reduced to a single text node by the intersection observer.
	const style = numbered ? { counterReset: `source-line ${index * BAND_LINES}` } : undefined;
	if (html) return <span data-band={index} style={style} dangerouslySetInnerHTML={{ __html: html }} />;
	if (!numbered) return <span data-band={index}>{text}</span>;
	const lines = text.split("\n");
	return <span data-band={index} style={style}>{lines.map((line, i) =>
		i === lines.length - 1 && !line ? null :
			<span key={i} className="line">{line}{i < lines.length - 1 ? "\n" : ""}</span>
	)}</span>;
});

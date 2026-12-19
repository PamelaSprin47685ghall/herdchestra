import { useEffect, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { highlightCode } from "@herd/deer-flow-ui/ai-elements/code-block";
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
export function CodeFrame({
	code,
	lang = "text",
	header,
	embedded = false,
	maxHeightClass = "",
	className = "",
}: {
	code: string;
	lang?: string;
	header?: ReactNode;
	embedded?: boolean;
	maxHeightClass?: string;
	className?: string;
}) {
	const dark = useIsDark();
	const [html, setHtml] = useState("");

	useEffect(() => {
		let cancelled = false;
		if (!code) {
			setHtml("");
			return;
		}
		highlightCode(code, (lang || "text") as never)
			.then((output) => {
				if (cancelled) return;
				setHtml(dark ? output.replaceAll("var(--shiki-light", "var(--shiki-dark") : output);
			})
			.catch(() => {
				if (!cancelled) setHtml("");
			});
		return () => {
			cancelled = true;
		};
	}, [code, lang, dark]);

	const codeBody = html ? (
		<div
			className="px-3.5 py-2.5 text-xs leading-relaxed [&_code]:font-mono [&_pre]:m-0 [&_pre]:!bg-transparent [&_pre]:p-0"
			dangerouslySetInnerHTML={{ __html: html }}
		/>
	) : (
		<pre className="text-foreground m-0 px-3.5 py-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap">
			<code>{code}</code>
		</pre>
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
}

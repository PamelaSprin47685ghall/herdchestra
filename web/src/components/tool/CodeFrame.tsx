import { useEffect, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { highlightCode } from "@herd/deer-flow-ui/ai-elements/code-block";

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
 * Single unified Clearlooks + Content-Blue code frame shared across Markdown
 * code blocks, tool outputs (read/write/eval), and artifact previews — zero
 * dual-skin divergence.
 */
export function CodeFrame({
	code,
	lang = "text",
	header,
	maxHeightClass = "max-h-96",
	className = "",
}: {
	code: string;
	lang?: string;
	header?: ReactNode;
	maxHeightClass?: string;
	className?: string;
}) {
	const dark = useIsDark();
	const [html, setHtml] = useState("");
	const [copied, setCopied] = useState(false);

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

	const copy = async () => {
		try {
			await navigator.clipboard?.writeText(code);
			setCopied(true);
			setTimeout(() => setCopied(false), 1600);
		} catch {
			// Ignore clipboard failures in restricted contexts.
		}
	};

	return (
		<div className={`clearlooks-subframe overflow-hidden ${className}`}>
			<div className="clearlooks-bar clearlooks-code-bar flex items-center gap-2 border-b px-3 py-1.5 text-xs">
				<div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
					{header ?? <span className="truncate font-mono font-medium">{lang || "text"}</span>}
				</div>
				<button
					type="button"
					onClick={() => void copy()}
					className="clearlooks-btn inline-flex h-6 shrink-0 items-center gap-1 px-2 text-[11px]"
					aria-label="复制代码"
				>
					{copied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
					<span>{copied ? "已复制" : "复制"}</span>
				</button>
			</div>
			<div className={`clearlooks-well ${maxHeightClass} overflow-auto`}>
				{html ? (
					<div
						className="px-4 py-3 text-xs leading-relaxed [&_code]:font-mono [&_pre]:m-0 [&_pre]:!bg-transparent [&_pre]:p-0"
						dangerouslySetInnerHTML={{ __html: html }}
					/>
				) : (
					<pre className="text-foreground m-0 overflow-auto px-4 py-3 font-mono text-xs leading-relaxed whitespace-pre-wrap">
						<code>{code}</code>
					</pre>
				)}
			</div>
		</div>
	);
}

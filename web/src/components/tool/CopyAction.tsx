import { useEffect, useRef, useState } from "react";
import { CheckIcon, CopyIcon } from "lucide-react";

type CopyState = "idle" | "copied" | "failed";

export function CopyActionButton({
	text,
	variant = "pill",
	ariaTarget = "内容",
	className = "",
}: {
	text: string;
	variant?: "pill" | "icon";
	ariaTarget?: string;
	className?: string;
}) {
	const [copyState, setCopyState] = useState<CopyState>("idle");
	const resetTimer = useRef<number | undefined>(undefined);
	const copyable = text.trim().length > 0;

	useEffect(
		() => () => {
			window.clearTimeout(resetTimer.current);
		},
		[],
	);

	const handleCopy = async () => {
		if (!copyable) return;
		try {
			if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
				throw new Error("clipboard unavailable");
			}
			await navigator.clipboard.writeText(text);
			setCopyState("copied");
		} catch {
			setCopyState("failed");
		}
		window.clearTimeout(resetTimer.current);
		resetTimer.current = window.setTimeout(() => setCopyState("idle"), 1800);
	};

	const label = copyState === "copied" ? "已复制" : copyState === "failed" ? "复制失败" : "复制";
	const aria =
		copyState === "copied"
			? `已复制${ariaTarget}`
			: copyState === "failed"
				? `复制${ariaTarget}失败`
				: `复制${ariaTarget}`;

	if (variant === "icon") {
		return (
			<button
				type="button"
				onClick={(event) => {
					event.stopPropagation();
					void handleCopy();
				}}
				disabled={!copyable}
				aria-label={aria}
				title={label}
				className={`text-muted-foreground/80 hover:text-foreground inline-flex size-7 shrink-0 items-center justify-center rounded-sm transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${copyState === "failed" ? "text-[var(--bot-red-fg)]" : ""} ${className}`}
			>
				{copyState === "copied" ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
			</button>
		);
	}

	return (
		<button
			type="button"
			onClick={(event) => {
				event.stopPropagation();
				void handleCopy();
			}}
			disabled={!copyable}
			className={`clearlooks-btn inline-flex h-6 shrink-0 items-center gap-1 px-2 text-[11px] shadow-xs disabled:cursor-not-allowed disabled:opacity-45 ${copyState === "failed" ? "text-[var(--bot-red-fg)]" : ""} ${className}`}
			aria-label={aria}
		>
			{copyState === "copied" ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
			<span aria-live="polite">{label}</span>
		</button>
	);
}

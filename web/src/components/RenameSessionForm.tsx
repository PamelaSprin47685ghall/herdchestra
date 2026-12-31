import { useEffect, useRef, useState } from "react";
import { CheckIcon, Loader2Icon, XIcon } from "lucide-react";
import type { SessionSummary } from "../protocol/types";

export function RenameSessionForm({ session, save, cancel }: {
	session: SessionSummary;
	save: (id: string, title: string) => Promise<void>;
	cancel: () => void;
}) {
	const [name, setName] = useState(session.title ?? "");
	const [pending, setPending] = useState(false);
	const [failed, setFailed] = useState(false);
	const input = useRef<HTMLInputElement>(null);
	useEffect(() => { input.current?.select(); }, []);
	const title = name.trim();
	return (
		<form data-slot="session-rename" className="clearlooks-subframe bot-surface px-2 py-2"
			onSubmit={async event => {
				event.preventDefault();
				if (!title || pending || title.length > 120) return;
				setPending(true);
				setFailed(false);
				try {
					await save(session.id, title);
					cancel();
				} catch {
					setPending(false);
					setFailed(true);
				}
			}}>
			<div className="flex items-center gap-1">
				<input ref={input} aria-label="会话名称" placeholder="输入会话名称" maxLength={120}
					className="clearlooks-input text-foreground min-w-0 flex-1 px-2 py-1 text-base md:text-sm" value={name} readOnly={pending}
					onChange={event => { setName(event.target.value); setFailed(false); }}
					onKeyDown={event => {
						if (event.nativeEvent.isComposing) return;
						if (event.key === "Escape") {
							event.preventDefault();
							event.stopPropagation();
							if (!pending) cancel();
						}
					}} />
				<button className="clearlooks-btn grid size-8 place-items-center" type="submit"
					aria-label="保存名称" title="保存名称" disabled={pending || !title || title.length > 120}>
					{pending ? <Loader2Icon className="size-4 animate-spin" /> : <CheckIcon className="size-4" />}
				</button>
				<button className="clearlooks-btn grid size-8 place-items-center" type="button"
					aria-label="取消改名" title="取消改名" disabled={pending} onClick={cancel}><XIcon className="size-4" /></button>
			</div>
			{failed && <div role="alert" className="text-destructive mt-1 text-xs">未确认保存，请刷新核对或重试。</div>}
		</form>
	);
}

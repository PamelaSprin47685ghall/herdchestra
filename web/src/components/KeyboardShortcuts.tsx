import { usePreferences } from "../hooks/use-preferences";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { KeyboardIcon, XIcon } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@herd/deer-flow-ui/ui/dialog";
import { Tooltip, TooltipContent, TooltipTrigger } from "@herd/deer-flow-ui/ui/tooltip";
import { isShortcutHelp, shortcutGuide } from "../lib/keyboard-shortcuts";


function KeyChoices({ keys, mod }: { keys: string[]; mod: string }) {
	return (
		<dd className="flex max-w-[62%] shrink-0 flex-wrap items-center justify-end gap-1 text-xs">
			{keys.map((chord, index) => (
				<span key={chord} className="inline-flex items-center gap-1">
					{index > 0 && <span className="text-muted-foreground">或</span>}
					{chord.split("+").map((key, i) => (
						<Fragment key={key}>
							{i > 0 && "+"}
							<kbd>{key === "Mod" ? mod : key}</kbd>
						</Fragment>
					))}
				</span>
			))}
		</dd>
	);
}

export function KeyboardShortcuts() {
	const [open, setOpen] = useState(false);
	const preferences = usePreferences();
	const [searchable, setSearchable] = useState(false);
	const guide = shortcutGuide(searchable, preferences);
	const previous = useRef<HTMLElement | null>(null);
	const trigger = useRef<HTMLButtonElement>(null);
	const mod = /Mac|iPhone|iPad|iPod/.test(navigator.platform) ? "⌘" : "Ctrl";

	const show = useCallback(() => {
		previous.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		// Search is not offered on an empty conversation or by every workbench build.
		setSearchable(Boolean(document.querySelector('button[aria-label="搜索当前对话"]')));
		setOpen(true);
	}, []);

	useEffect(() => {
		const keydown = (event: KeyboardEvent) => {
			if (!isShortcutHelp(event)) return;
			if (!open && document.querySelector('[role="alertdialog"], [role="dialog"][data-state="open"], [role="menu"]')) return;
			event.preventDefault();
			event.stopPropagation();
			if (event.repeat) return;
			if (open) setOpen(false);
			else show();
		};
		window.addEventListener("keydown", keydown, true);
		return () => window.removeEventListener("keydown", keydown, true);
	}, [open, show]);

	return (
		<>
			<Tooltip>
				<TooltipTrigger asChild>
					<button type="button" ref={trigger} className="clearlooks-btn inline-flex size-7 items-center justify-center"
						aria-label="键盘快捷键" aria-keyshortcuts="Control+/ Meta+/" aria-haspopup="dialog" onClick={show}>
						<KeyboardIcon className="size-4" />
					</button>
				</TooltipTrigger>
				<TooltipContent>键盘快捷键　{mod} + /</TooltipContent>
			</Tooltip>
			<Dialog open={open} onOpenChange={setOpen}>
				<DialogContent showCloseButton={false} data-slot="shortcut-guide"
					className="flex max-h-[90dvh] min-w-0 flex-col gap-0 overflow-hidden rounded-2xl p-0 sm:max-w-[min(56rem,94vw)]"
					onCloseAutoFocus={event => {
						event.preventDefault();
						const target = previous.current;
						(target?.isConnected && target !== document.body ? target : trigger.current)?.focus({ preventScroll: true });
					}}>
					<div className="flex items-center gap-3 border-b px-5 py-4 sm:px-6">
						<div className="min-w-0 flex-1">
							<DialogTitle>键盘快捷键</DialogTitle>
							<DialogDescription className="mt-1 text-xs">
								{guide.actions} 项操作 · {guide.bindings} 种快捷键
							</DialogDescription>
						</div>
						<button type="button" className="clearlooks-btn grid size-8 place-items-center"
							aria-label="关闭快捷键列表" onClick={() => setOpen(false)}>
							<XIcon className="size-4" />
						</button>
					</div>
					<div className="grid min-h-0 gap-5 overflow-y-auto overscroll-contain px-5 py-5 sm:px-6 md:grid-cols-2 md:gap-9"
						tabIndex={0} role="region" aria-label="快捷键列表">
						{guide.columns.map(groups => (
							<div key={groups[0].title} className="min-w-0 space-y-5">
								{groups.map(group => (
									<section key={group.title}>
										<h3 className="text-muted-foreground mb-1 text-xs font-semibold">{group.title}</h3>
										<dl>
											{group.rows.map(({ action, keys }) => (
												<div key={action} className="flex min-h-8 items-center justify-between gap-2 py-1 text-sm">
													<dt>{action}</dt>
													<KeyChoices keys={keys} mod={mod} />
												</div>
											))}
										</dl>
										{group.note && (
											<p className="text-muted-foreground mt-1 text-xs">{group.note}</p>
										)}
									</section>
								))}
							</div>
						))}
					</div>
				</DialogContent>
			</Dialog>
		</>
	);
}

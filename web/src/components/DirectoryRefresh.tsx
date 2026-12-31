import { Tooltip, TooltipContent, TooltipTrigger } from "@herd/deer-flow-ui/ui/tooltip";
import type { ReactElement } from "react";
import { Loader2 } from "lucide-react";

export function DirectoryActivity({ pending }: { pending: boolean }) {
	return <span role="status" className="text-muted-foreground size-4 shrink-0 self-center">
		{pending && <>
			<Loader2 aria-hidden="true" className="size-4 motion-safe:animate-spin" />
			<span className="sr-only">正在处理…</span>
		</>}
	</span>;
}

export function DirectoryRefresh({ label, pending, children }: {
	label: string;
	pending: boolean;
	children: ReactElement;
}) {
	return <>
		<DirectoryActivity pending={pending} />
		<Tooltip>
			<TooltipTrigger asChild>{children}</TooltipTrigger>
			<TooltipContent>{label}</TooltipContent>
		</Tooltip>
	</>;
}

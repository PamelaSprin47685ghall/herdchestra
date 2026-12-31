import * as Dialog from "@radix-ui/react-dialog";
import type { ComponentProps } from "react";

export function SidePanel({ children, ...props }: ComponentProps<typeof Dialog.Content>) {
	return <>
		<Dialog.Overlay className="fixed inset-0 z-50 bg-black/30" />
		<Dialog.Content className="bg-background text-foreground fixed inset-y-0 right-0 z-50 flex h-dvh w-full flex-col border-l shadow-xl sm:max-w-[30rem]" {...props}>
			{children}
		</Dialog.Content>
	</>;
}

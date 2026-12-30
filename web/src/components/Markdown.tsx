import { lazy, memo, type ComponentProps } from "react";
import { Deferred } from "./Deferred";

const Renderer = lazy(() => import("./IncremarkMessage").then(module => ({ default: module.IncremarkMessage })));

export const IncremarkMessage = memo(function Message(props: ComponentProps<typeof Renderer>) {
	const text = props.text ?? (typeof props.children === "string" ? props.children : "");
	if (!text) return null;
	return (
		<Deferred fallback={<div className="whitespace-pre-wrap break-words">{text}</div>}>
			<Renderer {...props} />
		</Deferred>
	);
});

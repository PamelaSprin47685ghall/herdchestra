import { useMemo, useState } from "react";
import { svgPreview } from "../lib/svg-preview";
import { CodeFrame, useIsDark } from "./tool/CodeFrame";
import { CopyActionButton } from "./tool/CopyAction";

export function SvgCodeBlock({ code }: { code: string }) {
	const dark = useIsDark();
	const image = useMemo(() => svgPreview(code, dark), [code, dark]);
	const [failed, setFailed] = useState<string | null>(null);
	const [source, setSource] = useState(false);
	const [expanded, setExpanded] = useState(false);
	if (!image || failed === image.src) {
		return <CodeFrame code={code} lang="svg" className="my-2.5" />;
	}
	return (
		<div className="clearlooks-subframe my-2.5 overflow-clip">
			<div className="clearlooks-code-bar flex items-center gap-1 border-b px-3 py-1 text-xs whitespace-nowrap">
				<span className="flex-1 font-mono font-medium">svg</span>
				<button type="button" className="clearlooks-btn h-8 cursor-pointer px-2" onClick={() => setSource(!source)}>
					{source ? "预览" : "源码"}
				</button>
				<CopyActionButton text={code} ariaTarget="代码" className="min-h-8 cursor-pointer" />
			</div>
			{source ? <CodeFrame code={code} lang="svg" embedded className="clearlooks-well" /> : (
				<div className="overflow-x-auto p-2">
					<button type="button" aria-label={expanded ? "缩小 SVG" : "放大 SVG"}
						className={expanded ? "block w-[200%] cursor-zoom-out" : "block w-full cursor-zoom-in"}
						onClick={() => setExpanded(!expanded)}>
						<img alt={image.alt} src={image.src} onError={() => setFailed(image.src)}
							className={expanded ? "mx-auto block h-auto w-full" : "mx-auto block h-auto max-h-[70dvh] max-w-full object-contain"} />
					</button>
				</div>
			)}
		</div>
	);
}

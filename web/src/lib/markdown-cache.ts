import { createIncremarkParser, type IncremarkParser } from "@incremark/core";
import { payloadWeight, WeightedCache } from "./weighted-cache";

export const markdownOptions = { gfm: true, math: true, breaks: true, htmlTree: true, containers: true };

function snapshot(parser: IncremarkParser) {
	return {
		blocks: parser.getCompletedBlocks(),
		definitions: parser.getDefinitionMap(),
		footnoteDefinitions: parser.getFootnoteDefinitionMap(),
		footnoteReferenceOrder: parser.getFootnoteReferenceOrder(),
	};
}

// Only immutable parser output is retained. No React state, DOM, theme or
// partial streaming text survives an unmount in this cache.
export class MarkdownCache {
	private readonly entries = new WeightedCache<string, ReturnType<typeof snapshot>>(96, 8 * 1024 * 1024);

	read(content: string) {
		const hit = this.entries.get(content);
		if (hit) return hit;
		const parser = createIncremarkParser(markdownOptions);
		parser.render(content);
		return this.completed(content, parser);
	}

	completed(content: string, parser: IncremarkParser) {
		const result = snapshot(parser);
		if (content.length <= 256 * 1024) {
			this.entries.set(content, result, content.length * 2 + payloadWeight(result));
		}
		return result;
	}
}

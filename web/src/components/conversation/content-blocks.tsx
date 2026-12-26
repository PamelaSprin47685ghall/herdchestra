import { usePreferences } from "../../hooks/use-preferences";
import { QuotePreviews } from "../QuotePreviews";
import { splitQuotedPrompt } from "../../lib/quote";
import { memo, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronDownIcon, CircleSlashIcon, FileIcon } from "lucide-react";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@herd/deer-flow-ui/ui/collapsible";
import { ToolStepCard } from "../ToolStepCard";
import { TerminalView } from "../tool/TerminalView";
import type {
  MessageBlock,
  ToolExecution,
  UiMessage,
} from "../../protocol/types";

function textBlocks(message: UiMessage, type: "text" | "thinking"): string {
  return (message.blocks ?? [])
    .filter((block) => block.type === type)
    .map((block) => ("text" in block ? block.text : ""))
    .filter(Boolean)
    .join("\n");
}

function imageBlocks(
  message: UiMessage,
): Array<Extract<MessageBlock, { type: "image" }>> {
  return (message.blocks ?? []).filter(
    (block): block is Extract<MessageBlock, { type: "image" }> =>
      block.type === "image",
  );
}

export function userMessageText(message: UiMessage): string {
  return textBlocks(message, "text") || message.text || "";
}

const PROMPT_PREVIEW_LINES = 6;
// CSS clipping alone still lays out every line of a large pasted file.
// Keep the full string for copy, disclosure and in-preview search jumps.
const PROMPT_PREVIEW_CHARS = 2048;

function PromptText({ text, reveal }: { text: string; reveal?: object | null }) {
  const id = useId();
  const content = useRef<HTMLDivElement>(null);
  const [canFold, setCanFold] = useState(false);
  const { foldPrompt } = usePreferences();
  const [manual, setExpanded] = useState<boolean | null>(null);
  const expanded = manual ?? !foldPrompt;
  const shortened = !expanded && text.length > PROMPT_PREVIEW_CHARS;
  useLayoutEffect(() => { if (reveal) setExpanded(true); }, [reveal]);

  useLayoutEffect(() => {
    const node = content.current;
    if (!node) return;
    // Measure the unclipped text so wrapping, font changes and resizing work in both states.
    const observer = new ResizeObserver(([entry]) => {
      const lineHeight = parseFloat(getComputedStyle(node).lineHeight);
      setCanFold(entry.contentRect.height > PROMPT_PREVIEW_LINES * lineHeight + 0.5);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  return (
    <>
      <div
        id={id}
        data-slot="prompt-text"
        data-quotable=""
        data-clipped={shortened || (canFold && !expanded) ? true : undefined}
        style={{ maxBlockSize: expanded ? undefined : `${PROMPT_PREVIEW_LINES}lh` }}
      >
        <div ref={content} className="whitespace-pre-wrap">{shortened ? text.slice(0, PROMPT_PREVIEW_CHARS) : text}</div>
      </div>
      {(canFold || text.length > PROMPT_PREVIEW_CHARS) && (
        <button
          type="button"
          data-slot="prompt-toggle"
          aria-expanded={expanded}
          aria-controls={id}
          onClick={() => setExpanded(!expanded)}
          className="text-muted-foreground hover:text-foreground flex items-center gap-1 text-xs font-medium"
        >
          {expanded ? "收起" : "展开全文"}
          <ChevronDownIcon aria-hidden="true" className={expanded ? "size-3.5 rotate-180" : "size-3.5"} />
        </button>
      )}
    </>
  );
}

export function UserBlocks({ message, text, reveal }: { message: UiMessage; text: string; reveal?: object | null }) {
  const images = imageBlocks(message);
  // Search needs the original Markdown, including prefixes, for exact match offsets.
  const prompt = useMemo(() => reveal ? { excerpts: [], body: text } : splitQuotedPrompt(text), [text, reveal]);
  return (
    <>
      {prompt.excerpts.length > 0 && <QuotePreviews excerpts={prompt.excerpts} />}
      {prompt.body && <PromptText text={prompt.body} reveal={reveal} />}
      {images.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {images.map((image, index) =>
            image.url ? (
              <img
                key={`${image.url}-${index}`}
                src={image.url}
                alt={image.alt ?? "附件"}
                className="max-h-64 rounded-md border object-contain"
              />
            ) : null,
          )}
        </div>
      )}
    </>
  );
}

export const TerminalRun = memo(function TerminalRun({
  message,
}: {
  message: UiMessage;
}) {
  const command = message.command ?? message.code ?? "";
  const output = message.output ?? textBlocks(message, "text");
  const isPython = message.role === "pythonExecution";
  // One shell card for both the tool path and the bare execution path: the same
  // flat section row, the same ANSI terminal, so a run never looks like a
  // second, poorer cousin of a `bash` tool call.
  return (
    <div
      className="tool-card"
      data-kind="bash"
      data-open="true"
      data-state={message.isError ? "error" : "ok"}
    >
      <TerminalView
        output={output}
        command={command}
        language={isPython ? "python" : "bash"}
        exitCode={message.exitCode}
        excludeFromContext={message.excludeFromContext}
        showHeader
        embedded
        headerPosition="bottom"
      />
    </div>
  );
});

export function BoundarySummary({ message, reveal }: { message: UiMessage; reveal?: object | null }) {
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => { if (reveal) setOpen(true); }, [reveal]);
  const title =
    message.role === "compactionSummary" ? "上下文已压缩" : "分支摘要";
  const summary = message.summary ?? textBlocks(message, "text");
  return (
    <div className="flex items-center gap-3">
      <span className="bg-border h-px flex-1" />
      <Collapsible open={open} onOpenChange={setOpen} className="max-w-[80%]">
        <CollapsibleTrigger asChild>
          <button
            type="button"
            className="clearlooks-btn text-muted-foreground hover:text-foreground inline-flex items-center gap-1.5 px-2.5 py-1 text-xs"
          >
            <CircleSlashIcon className="size-3.5" />
            {title}
            <ChevronDownIcon className="size-3" />
          </button>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="clearlooks-subframe text-muted-foreground mt-2 px-3 py-2 text-sm">
            {summary || "（无摘要）"}
          </div>
        </CollapsibleContent>
      </Collapsible>
      <span className="bg-border h-px flex-1" />
    </div>
  );
}

const ROLE_LABEL: Record<UiMessage["role"], string> = {
  user: "用户",
  assistant: "助手",
  system: "系统",
  tool: "工具",
  toolResult: "工具结果",
  custom: "自定义消息",
  branchSummary: "分支摘要",
  compactionSummary: "上下文已压缩",
  bashExecution: "命令执行",
  pythonExecution: "Python 执行",
  developer: "开发者消息",
  fileMention: "文件引用",
};

export function NeutralMessage({ message }: { message: UiMessage }) {
  const label = message.customType || ROLE_LABEL[message.role] || message.role;
  const body = message.summary || textBlocks(message, "text") || message.text || "";
  return (
    <div className="clearlooks-subframe overflow-hidden text-sm">
      <div className="clearlooks-bar text-muted-foreground flex items-center gap-2 border-b px-3 py-1 text-xs">
        <FileIcon className="size-3.5" />
        <span className="tool-chip">{label}</span>
      </div>
      <div className="clearlooks-well px-3 py-2 whitespace-pre-wrap">{body}</div>
    </div>
  );
}

export function OrphanToolResult({
  message,
  tools,
  attachedToolIds,
}: {
  message: UiMessage;
  tools: Record<string, ToolExecution>;
  attachedToolIds: ReadonlySet<string>;
}) {
  const id = message.toolCallId ?? message.id;
  if (
    message.toolCallId &&
    (tools[message.toolCallId] || attachedToolIds.has(message.toolCallId))
  ) {
    return null;
  }
  const result =
    message.blocks?.map((block) => ("text" in block ? block.text : "")).join("\n") ??
    "";
  return (
    <ToolStepCard
      tool={{
        id,
        name: message.toolName ?? "tool",
        status: message.isError ? "failed" : "completed",
        result,
        isError: Boolean(message.isError),
      }}
    />
  );
}

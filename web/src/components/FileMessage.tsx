import { createContext, useContext, type ReactNode } from "react";
import { IncremarkInline, type Paragraph, type PhrasingContent } from "@incremark/react";
import { toast } from "sonner";
import { type FileAccess, fileMention, relativeFileLink } from "../lib/workspace-files";
import { NativeSource } from "./NativeSource";
import { useWorkspaceFiles } from "./WorkspaceFiles";

const Linkify = createContext(false);

// Work on parsed text only. Never rewrite Markdown source, code fences,
// existing link labels, image URLs or the text saved in the transcript.
function withFileLinks(nodes: PhrasingContent[]): PhrasingContent[] {
  return nodes.flatMap((node): PhrasingContent[] => {
    if (node.type === "strong" || node.type === "emphasis" || node.type === "delete") {
      return [{ ...node, children: withFileLinks(node.children) }];
    }
    if (node.type === "inlineCode" && fileMention(node.value)) {
      return [{ type: "link", url: node.value.split("/").map(encodeURIComponent).join("/"), children: [node] }];
    }
    if (node.type !== "text" || !node.value.includes(".")) return [node];
    const result: PhrasingContent[] = [];
    let from = 0;
    for (const match of node.value.matchAll(/(?:^|[\s：，。、“（(【])([\p{L}\p{N}_./-]+?)(?=$|[\s，。！？、；”（(）)】,;!?]|\.(?:\s|$))/gu)) {
      const value = match[1];
      if (!fileMention(value)) continue;
      const end = match.index + match[0].length;
      const start = end - value.length;
      if (start > from) result.push({ type: "text", value: node.value.slice(from, start) });
      result.push({ type: "link", url: value, children: [{ type: "text", value }] });
      from = end;
    }
    if (!from) return [node];
    if (from < node.value.length) result.push({ type: "text", value: node.value.slice(from) });
    return result;
  });
}

export function FileParagraph({ node }: { node: Paragraph }) {
  const linkify = useContext(Linkify);
  const nodes = linkify ? withFileLinks(node.children) : node.children;
  return <p className="incremark-paragraph"><IncremarkInline nodes={nodes} /></p>;
}

async function downloadLink(files: FileAccess, source: React.ContextType<typeof NativeSource>, href: string, path: string) {
  if (source) {
    const live = await source.client.sessionDirectories(source.sessionId, { action: "list" });
    if (live.cwd !== files.cwd) throw new Error("会话已切换，请重新选择文件。");
    if (!path) {
      for (const root of live.paths) {
        const relative = relativeFileLink(href, root);
        if (relative) return files.download([relative], root);
      }
    }
  }
  if (!path) throw new Error("文件不在当前工作目录内，无法下载。");
  return files.download([path]);
}

export function FileMessage({ className, streaming, children }: {
  className?: string;
  streaming: boolean;
  children: ReactNode;
}) {
  const workspace = useWorkspaceFiles();
  const source = useContext(NativeSource);
  return (
    <div className={className} onClickCapture={event => {
      if (!workspace || !(event.target instanceof Element) || !event.nativeEvent.isTrusted) return;
      const href = event.target.closest("a")?.getAttribute("href");
      if (!href) return;
      const path = relativeFileLink(href, workspace.files.cwd);
      if (path === null) return;
      event.preventDefault();
      event.stopPropagation();
      void downloadLink(workspace.files, source, href, path).catch(error => {
        if (error.name !== "AbortError") toast.error(error.message);
      });
    }}>
      <Linkify.Provider value={Boolean(workspace) && !streaming}>{children}</Linkify.Provider>
    </div>
  );
}

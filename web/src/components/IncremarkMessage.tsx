import { createContext, memo, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Incremark, IncremarkContainerProvider, useIncremark, ThemeProvider, defaultTheme, darkTheme as incremarkDarkTheme } from "@incremark/react";
import type { DesignTokens } from "@incremark/theme";
import { SvgCodeBlock } from "./SvgCodeBlock";
import { FileMessage, FileParagraph } from "./FileMessage";
import { MarkdownCache, markdownOptions } from "../lib/markdown-cache";
import { CodeFrame, useIsDark } from "./tool/CodeFrame";

// Markdown content shares the workbench typography and keeps its own
// syntax, math and table accents in both themes.
const SHARED_TYPOGRAPHY = {
  ...defaultTheme.typography,
  fontFamily: {
    base: "var(--font-prose, var(--font-serif))",
    mono: "var(--font-mono)",
  },
};

const lightTheme: DesignTokens = {
  ...defaultTheme,
  typography: SHARED_TYPOGRAPHY,
  color: {
    ...defaultTheme.color,
    brand: {
      ...defaultTheme.color.brand,
      primary: "#204e96",
      primaryHover: "#5b4391",
      primaryActive: "#0e5a6d",
      primaryLight: "#dce8f8",
    },
    text: {
      ...defaultTheme.color.text,
      primary: "#1a1a18",
      secondary: "#4a4a46",
      tertiary: "#5c5b56",
    },
    background: {
      ...defaultTheme.color.background,
      base: "transparent",
      elevated: "#fbfaf6",
      overlay: "#f1efe7",
    },
    border: {
      ...defaultTheme.color.border,
      subtle: "#c4d6ed",
      default: "#ccc8be",
      strong: "#9db7dc",
    },
    code: {
      ...defaultTheme.color.code,
      inlineText: "#5b4391",
      inlineBackground: "#e9e2f6",
      blockBackground: "#dce8f8",
      blockText: "#1a1a18",
      headerBackground: "#dce8f8",
    },
  },
};

const darkTheme: DesignTokens = {
  ...incremarkDarkTheme,
  typography: SHARED_TYPOGRAPHY,
  color: {
    ...incremarkDarkTheme.color,
    brand: {
      ...incremarkDarkTheme.color.brand,
      primary: "#a9c6f0",
      primaryHover: "#bda8e5",
      primaryActive: "#8fd4e3",
      primaryLight: "#141b26",
    },
    text: {
      ...incremarkDarkTheme.color.text,
      primary: "#e6e6dc",
      secondary: "#b5b5ac",
      tertiary: "#a3a299",
    },
    background: {
      ...incremarkDarkTheme.color.background,
      base: "transparent",
      elevated: "#171716",
      overlay: "#1f1e1c",
    },
    border: {
      ...incremarkDarkTheme.color.border,
      subtle: "#223045",
      default: "#33322f",
      strong: "#3c4f6b",
    },
    code: {
      ...incremarkDarkTheme.color.code,
      inlineText: "#bda8e5",
      inlineBackground: "#1c1824",
      blockBackground: "#141b26",
      blockText: "#e6e6dc",
      headerBackground: "#141b26",
    },
  },
};

export const MarkdownCacheContext = createContext<MarkdownCache | null>(null);

const noop = () => {};
const readOnlyDefinitions = {
  setDefinitions: noop, setFootnoteDefinitions: noop, setFootnoteReferenceOrder: noop,
  clearDefinitions: noop, clearFootnoteDefinitions: noop, clearFootnoteReferenceOrder: noop, clearAllDefinitions: noop,
};

function CompletedMarkdown({ cache, content }: { cache: MarkdownCache; content: string }) {
  const parsed = useMemo(() => cache.read(content), [cache, content]);
  const { blocks, ...definitions } = parsed;
  return (
    <IncremarkContainerProvider definitions={{ ...readOnlyDefinitions, ...definitions }}>
      <Incremark blocks={blocks} isDisplayComplete components={INCREMARK_COMPONENTS} />
    </IncremarkContainerProvider>
  );
}

// Keep a stream on the same parser through completion. Its last update
// can populate the cache directly without parsing the entire answer again.
function LiveMarkdown({ cache, content, streaming }: {
  cache: MarkdownCache | null;
  content: string;
  streaming: boolean;
}) {
  const state = useIncremark(markdownOptions);
  const { parser, append, reset, finalize } = state;
  const prior = useRef("");
  const finished = useRef(false);
  useEffect(() => {
    if (finished.current && content === prior.current && !streaming) return;
    if (finished.current || !content.startsWith(prior.current)) {
      reset();
      prior.current = "";
    }
    if (content.length > prior.current.length) append(content.slice(prior.current.length));
    prior.current = content;
    finished.current = !streaming;
    if (!streaming) {
      finalize();
      cache?.completed(content, parser);
    }
  }, [cache, content, streaming, parser, append, reset, finalize]);
  return <Incremark incremark={state} components={INCREMARK_COMPONENTS} />;
}

function MarkdownCodeBlock({ node, blockStatus }: {
  node: { lang?: string; value?: string };
  blockStatus?: "pending" | "stable" | "completed";
}) {
  if (node.lang?.toLowerCase() === "svg" && blockStatus === "completed" && node.value) {
    return <SvgCodeBlock code={node.value} />;
  }
  return (
    <CodeFrame
      code={node.value ?? ""}
      streaming={blockStatus === "pending"}
      lang={node.lang || "text"}
      className="my-2.5"
    />
  );
}

const INCREMARK_COMPONENTS = { code: MarkdownCodeBlock, paragraph: FileParagraph } as never;

export const IncremarkMessage = memo(function IncremarkMessage({
  text,
  children,
  streaming = false,
  className,
}: {
  text?: string;
  children?: ReactNode;
  streaming?: boolean;
  className?: string;
}) {
  const dark = useIsDark();
  const cache = useContext(MarkdownCacheContext);
  const [startedLive, setStartedLive] = useState(streaming);
  useEffect(() => { if (streaming) setStartedLive(true); }, [streaming]);
  const content = typeof text === "string" ? text : typeof children === "string" ? children : "";
  return (
    <FileMessage className={className} streaming={streaming}>
      <ThemeProvider theme={dark ? darkTheme : lightTheme}>
        {cache && !streaming && !startedLive
          ? <CompletedMarkdown cache={cache} content={content} />
          : <LiveMarkdown cache={cache} content={content} streaming={streaming} />}
      </ThemeProvider>
    </FileMessage>
  );
});

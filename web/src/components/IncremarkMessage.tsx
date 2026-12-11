import { memo, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { IncremarkContent, ThemeProvider, type DesignTokens } from "@incremark/react";
import { highlightCode } from "@herd/deer-flow-ui/ai-elements/shiki-highlight";
import { CopyButton } from "@herd/deer-flow-ui/workspace/copy-button";

const INCREMARK_OPTIONS = {
  gfm: true,
  math: true,
  htmlTree: false,
  typewriter: { enabled: false },
};

const typography = {
  fontFamily: {
    base: 'Charter, "TsangerJinKai02", "Songti SC", Georgia, serif',
    mono: 'ui-monospace, "SFMono-Regular", Menlo, monospace',
  },
  lineHeight: { tight: 1.25, normal: 1.55, relaxed: 1.7 },
};

const lightColors = {
  text: { primary: "#1a1a18", secondary: "#4a4a46", tertiary: "#5c5b56" },
  background: { base: "#ede9e0", elevated: "#f7f6f2", overlay: "#e0ddd3" },
  border: { subtle: "#e0ddd3", default: "#ccc8be", strong: "#bfbbb0" },
  // Content accents (orthogonal to botanical chrome): blue links/headings,
  // violet emphasis/code, cyan highlights — mirrors app.css --content-* tokens.
  brand: { primary: "#204e96", primaryHover: "#5b4391", primaryLight: "#d8e6f5" },
  code: {
    inlineBackground: "#e3ddf2",
    inlineText: "#5b4391",
    blockBackground: "#ede9e0",
    blockText: "#0e5a6d",
    headerBackground: "#d8e6f5",
  },
};

const lightTheme = {
  color: lightColors,
  typography,
  border: { radius: { sm: "3px", md: "6px", lg: "10px" } },
} as unknown as Partial<DesignTokens>;

const darkColors = {
  text: { primary: "#e6e6dc", secondary: "#b5b5ac", tertiary: "#a3a299" },
  background: { base: "#0f0f0f", elevated: "#080807", overlay: "#1f1e1d" },
  border: { subtle: "#1f1e1d", default: "#33322f", strong: "#403e3b" },
  brand: { primary: "#a9c6f0", primaryHover: "#bda8e5", primaryLight: "#141b26" },
  code: {
    inlineBackground: "#191620",
    inlineText: "#bda8e5",
    blockBackground: "#0f0f0f",
    blockText: "#8fd4e3",
    headerBackground: "#141b26",
  },
};

const darkTheme = {
  color: darkColors,
  typography,
  border: { radius: { sm: "3px", md: "6px", lg: "10px" } },
} as unknown as Partial<DesignTokens>;

const darkListeners = new Set<() => void>();
let darkObserver: MutationObserver | null = null;

function readDark() {
  if (typeof document === "undefined") return false;
  return document.documentElement.classList.contains("dark");
}

function subscribeDark(callback: () => void) {
  if (typeof document === "undefined") return () => {};
  darkListeners.add(callback);
  if (!darkObserver) {
    darkObserver = new MutationObserver(() => {
      readDark();
      for (const listener of darkListeners) listener();
    });
    darkObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });
  }
  return () => {
    darkListeners.delete(callback);
    if (darkListeners.size === 0) {
      darkObserver?.disconnect();
      darkObserver = null;
    }
  };
}

function useIsDark() {
  return useSyncExternalStore(subscribeDark, readDark, () => false);
}

function DiffStyleCodeBlock({ node }: { node: { lang?: string; value?: string } }) {
  const dark = useIsDark();
  const code = node.value ?? "";
  const lang = node.lang || "text";
  const [html, setHtml] = useState("");

  useEffect(() => {
    let cancelled = false;
    highlightCode(code, lang as never)
      .then((output) => {
        if (cancelled) return;
        setHtml(dark ? output.replaceAll("var(--shiki-light", "var(--shiki-dark") : output);
      })
      .catch(() => {
        if (!cancelled) setHtml("");
      });
    return () => {
      cancelled = true;
    };
  }, [code, lang, dark]);

  return (
    <div className="my-2 overflow-hidden rounded-lg border border-[var(--content-blue-soft)] bg-[var(--content-blue-soft)]/35">
      <div className="flex items-center justify-between border-b border-[var(--content-blue-soft)] bg-[var(--content-blue-soft)] px-3 py-1 text-xs text-[var(--content-blue)]">
        <span className="truncate font-mono">{lang}</span>
        <CopyButton clipboardData={code} className="size-6" />
      </div>
      {html ? (
        <div
          className="overflow-x-auto px-4 py-3 text-xs [&_code]:font-mono [&_pre]:m-0 [&_pre]:!bg-transparent [&_pre]:p-0"
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : (
        <pre className="overflow-auto px-4 py-3 font-mono text-xs leading-relaxed text-foreground">
          <code>{code}</code>
        </pre>
      )}
    </div>
  );
}

const INCREMARK_COMPONENTS = { code: DiffStyleCodeBlock } as never;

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
  const content = text ?? (typeof children === "string" ? children : "");
  return (
    <div className={className}>
      <ThemeProvider theme={dark ? darkTheme : lightTheme}>
        <IncremarkContent
          content={content}
          isFinished={!streaming}
          incremarkOptions={INCREMARK_OPTIONS}
          components={INCREMARK_COMPONENTS}
        />
      </ThemeProvider>
    </div>
  );
});

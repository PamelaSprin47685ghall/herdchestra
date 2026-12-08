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
  text: { primary: "#141413", secondary: "#504e49", tertiary: "#6b6a64" },
  background: { base: "#f5f4ed", elevated: "#faf9f5", overlay: "#e8e6dc" },
  border: { subtle: "#e8e6dc", default: "#d8d5c8", strong: "#c9c5b6" },
  // Aligned with app.css --link/--link-hover: the uncalibrated #9b2c2c flips
  // to #641c1c, which is unreadable on the near-black page.
  brand: { primary: "#230a0a", primaryHover: "#1f0808", primaryLight: "#EEF2F7" },
  code: {
    inlineBackground: "#e8e6dc",
    inlineText: "#3d3d3a",
    blockBackground: "#f5f4ed",
    blockText: "#3d3d3a",
    headerBackground: "#e8e6dc",
  },
};

const lightTheme = {
  color: lightColors,
  typography,
  border: { radius: { sm: "3px", md: "6px", lg: "10px" } },
} as unknown as Partial<DesignTokens>;

const darkColors = {
  text: { primary: "#ece8de", secondary: "#b4ab9d", tertiary: "#8d867a" },
  background: { base: "#171614", elevated: "#1e1c19", overlay: "#282521" },
  border: { subtle: "#2b2824", default: "#36322c", strong: "#49433b" },
  brand: { primary: "#e09d7c", primaryHover: "#ecb295", primaryLight: "#2e241f" },
  code: {
    inlineBackground: "#26231f",
    inlineText: "#e8dfd2",
    blockBackground: "#1b1916",
    blockText: "#e8dfd2",
    headerBackground: "#23201c",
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
    <div className="my-2 overflow-hidden rounded-lg border border-border bg-muted/30">
      <div className="flex items-center justify-between border-b bg-muted/50 px-3 py-1 text-xs text-muted-foreground">
        <span className="truncate font-mono">{lang}</span>
        <CopyButton clipboardData={code} className="size-6" />
      </div>
      {html ? (
        <div
          className="overflow-x-auto p-3 text-xs [&_code]:font-mono [&_pre]:m-0 [&_pre]:!bg-transparent [&_pre]:p-0"
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : (
        <pre className="overflow-auto p-3 font-mono text-xs text-foreground">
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

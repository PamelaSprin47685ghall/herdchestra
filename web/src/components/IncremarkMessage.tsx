import { memo } from "react";
import type { ReactNode } from "react";
import { IncremarkContent, ThemeProvider, defaultTheme, darkTheme as incremarkDarkTheme } from "@incremark/react";
import type { DesignTokens } from "@incremark/theme";
import { CodeFrame, useIsDark } from "./tool/CodeFrame";

// Orthogonal cool-accent content themes: blues, cyans, and violets live inside
// Markdown prose/code/tables while the Kami-botanical shell stays warm & calm.
const SHARED_TYPOGRAPHY = {
  ...defaultTheme.typography,
  fontFamily: {
    base: "var(--font-serif)",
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

// Treat single `\n` as `<br>` via the default marked engine's `breaks` option.
// `@incremark/core` omits `breaks` from ParserOptions even though MarkedAstBuilder forwards it.
const INCREMARK_OPTIONS = { gfm: true, math: true, breaks: true } as { gfm: boolean; math: boolean };

function MarkdownCodeBlock({ node }: { node: { lang?: string; value?: string } }) {
  return (
    <CodeFrame
      code={node.value ?? ""}
      lang={node.lang || "text"}
      className="my-2.5"
    />
  );
}

const INCREMARK_COMPONENTS = { code: MarkdownCodeBlock } as never;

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
  const content = typeof text === "string" ? text : typeof children === "string" ? children : "";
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

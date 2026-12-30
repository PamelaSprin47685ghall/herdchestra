import { describe, expect, test } from "bun:test";
import { createInitialWebState, reduceWebState } from "../../web/src/protocol/store";
import { selectUsage } from "../../web/src/protocol/selectors";
import { formatContextTooltip } from "../../web/src/lib/shell-view";

function stateWithUsage(usage) {
  return { ...createInitialWebState(), usage };
}

const usageMatrix = [
  {
    label: "percent-only 42 is a known percentage",
    usage: { percent: 42 },
    percent: 42,
    percentKnown: true,
  },
  {
    label: "explicit fractional percent truncates 8.5 to 8",
    usage: { percent: 8.5 },
    percent: 8,
    percentKnown: true,
  },
  {
    label: "explicit zero is a known 0%",
    usage: { percent: 0 },
    percent: 0,
    percentKnown: true,
  },
  {
    label: "50 is known and unchanged",
    usage: { percent: 50 },
    percent: 50,
    percentKnown: true,
  },
  {
    label: "51 is known and unchanged",
    usage: { percent: 51 },
    percent: 51,
    percentKnown: true,
  },
  {
    label: "100 is known and unchanged",
    usage: { percent: 100 },
    percent: 100,
    percentKnown: true,
  },
  {
    label: "over 100 clamps to 100",
    usage: { percent: 150 },
    percent: 100,
    percentKnown: true,
  },
  {
    label: "negative clamps to 0",
    usage: { percent: -5 },
    percent: 0,
    percentKnown: true,
  },
  {
    label: "context percent truncates 8.5 to 8",
    usage: { context: { percent: 8.5 } },
    percent: 8,
    percentKnown: true,
  },
  {
    label: "context tokens/window truncates 77.66% to 77",
    usage: { context: { tokens: 198813, contextWindow: 256000 } },
    percent: 77,
    percentKnown: true,
  },
  {
    label: "context token_count/max_context_tokens derives 77",
    usage: { context: { token_count: 198813, max_context_tokens: 256000 } },
    percent: 77,
    percentKnown: true,
  },
  {
    label: "tokens without window is an unknown percentage",
    usage: { tokens: 1234 },
    percent: 0,
    percentKnown: false,
  },
  {
    label: "token breakdown without window is an unknown percentage",
    usage: { tokens: { input: 600, output: 34 } },
    percent: 0,
    percentKnown: false,
  },
  {
    label: "empty usage is an unknown percentage",
    usage: null,
    percent: 0,
    percentKnown: false,
  },
];

test("a saved conversation never borrows the prior session's context meter", () => {
  const previous = reduceWebState(createInitialWebState(), { type: "snapshot", session: { id: "old" }, usage: { percent: 72 } });
  const session = { id: "saved" };
  const preview = reduceWebState(previous, { type: "snapshot", session, readOnlyHistory: true });
  expect(selectUsage(previous).percent).toBe(72);
  expect(selectUsage(preview).percentKnown).toBe(false);
  const live = reduceWebState(preview, { type: "snapshot", session, usage: { percent: 0 } });
  expect(selectUsage(live)).toMatchObject({ percentKnown: true, percent: 0 });
});

describe("context meter usage collisions (selectUsage)", () => {
  for (const row of usageMatrix) {
    test(row.label, () => {
      const view = selectUsage(stateWithUsage(row.usage));
      expect(view.percent).toBe(row.percent);
      expect(view.percentKnown).toBe(row.percentKnown);
    });
  }
});

const tooltipMatrix = [
  {
    label: "percent-only 42 tooltip reports 42%",
    usage: selectUsage(stateWithUsage({ percent: 42 })),
    includes: ["上下文已用 42%"],
    excludes: [],
  },
  {
    label: "explicit 8.5% floors to 8%, never 9%",
    usage: { percent: 8.5, percentKnown: true, tokens: 100, contextWindow: 256000 },
    includes: ["上下文已用 8%"],
    excludes: ["上下文已用 9%"],
  },
  {
    label: "selector-produced 8.5% floors to 8%, never 9%",
    usage: selectUsage(stateWithUsage({ percent: 8.5 })),
    includes: ["上下文已用 8%"],
    excludes: ["上下文已用 9%"],
  },
  {
    label: "context-derived 77.66% reports 77%, never 78%",
    usage: selectUsage(
      stateWithUsage({ context: { tokens: 198813, contextWindow: 256000 } }),
    ),
    includes: ["上下文已用 77%"],
    excludes: ["上下文已用 78%"],
  },
  {
    label: "tokens without denominator never claims 0% (selector output)",
    usage: selectUsage(stateWithUsage({ tokens: 1234 })),
    includes: ["1,234", "tokens"],
    excludes: ["0%"],
  },
  {
    label: "tokens without denominator never claims 0% (direct view)",
    usage: { percent: 0, percentKnown: false, tokens: 1234 },
    includes: ["1,234", "tokens"],
    excludes: ["0%"],
  },
  {
    label: "breakdown without denominator never claims 0%",
    usage: { percent: 0, percentKnown: false, input: 100, output: 20, cost: 0.12 },
    includes: ["输入 100", "输出 20"],
    excludes: ["0%"],
  },
  {
    label: "known zero percent may report 0%",
    usage: { percent: 0, percentKnown: true, tokens: 0, contextWindow: 256000 },
    includes: ["上下文已用 0%"],
    excludes: [],
  },
];

describe("context meter tooltip collisions (formatContextTooltip)", () => {
  for (const row of tooltipMatrix) {
    test(row.label, () => {
      const text = formatContextTooltip(row.usage);
      for (const part of row.includes) expect(text).toContain(part);
      for (const part of row.excludes) expect(text).not.toContain(part);
    });
  }
});

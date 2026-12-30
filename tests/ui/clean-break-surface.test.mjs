// Clean-break surface falsification tests (QA RED branch).
// Contract: arrogant UI surfaces/components are DELETED (not hidden),
// AppShell no longer imports them, and telemetry/surface/widget frames
// arriving at the store must not disturb core state (messages/session/
// model) nor throw. If DevOps merely hides a component (file remains or
// AppShell still imports it), these tests MUST fail.

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { reduceWebState, createInitialWebState } from "../../web/src/protocol/store";

const ROOT = join(import.meta.dir, "..", "..");
const COMPONENTS = join(ROOT, "web/src/components");

/** Ordered requirement list (precedence preserved):
 *  R1 files deleted · R2 AppShell clean · R3 legacy copy gone ·
 *  R4 waste frames do not mutate core state · R5 waste frames never throw */
const DELETED_FILES = [
	"CommandPalette.tsx",
	"TelemetryPane.tsx",
	"ConversationOutline.tsx",
	"TuiSurfaceOverlay.tsx",
	"ModelPickerDialog.tsx",
	"WorkbenchDrawer.tsx",
	"SubagentStrip.tsx",
	"InteractionDock.tsx",
	"TodoDock.tsx",
	"tool/JsStudioCard.tsx",
	"tui-surface/node-view.tsx",
	"tui-surface/keyboard.tsx",
];

const FORBIDDEN_TOKENS = [
	"CommandPalette",
	"TelemetryPane",
	"ConversationOutline",
	"TuiSurfaceOverlay",
	"ModelPickerDialog",
	"WorkbenchDrawer",
	"SubagentStrip",
	"InteractionDock",
	"TodoDock",
	"JsStudioCard",
	"WidgetStrip",
	"wideMode",
	"⌘.",
	"打开文件产物抽屉",
];

function seededState() {
	let state = createInitialWebState();
	state = reduceWebState(state, {
		type: "snapshot",
		seq: 10,
		session: { id: "sess-A", title: "Session A", cwd: "/tmp/proj" },
		models: [{ provider: "anthropic", id: "claude-sonnet-4.5" }],
		sessions: [{ id: "sess-A" }, { id: "sess-B" }],
		messages: [{ id: "m1", role: "user", blocks: [{ type: "text", text: "keep me" }] }],
	});
	return state;
}

const coreOf = (s) => ({
	session: s.session,
	messages: s.messages,
	model: s.model,
	models: s.models,
	sessions: s.sessions,
});

/** Subsets of R4+R5: each waste frame alone, and all three stacked. */
const WASTE_FRAME_ROWS = [
	{
		name: "telemetry.update alone",
		frames: [{
			type: "telemetry.update",
			telemetry: {
				prefix: { latest: null, history: [], breakCount: 9, preservedCount: 1 },
				ledger: { updatedAt: 1, total: {}, buckets: [] },
			},
		}],
	},
	{
		name: "surface.frame alone",
		frames: [{ type: "surface.frame", sf: "s:web", s: 99, ops: [] }],
	},
	{
		name: "widget.update alone",
		frames: [{ type: "widget.update", key: "k1", lines: ["noise"] }],
	},
	{
		name: "telemetry+surface+widget stacked",
		frames: [
			{ type: "telemetry.update", telemetry: { prefix: { latest: null, history: [], breakCount: 3, preservedCount: 0 }, ledger: { updatedAt: 2, total: {}, buckets: [] } } },
			{ type: "surface.frame", sf: "s:web", s: 100, ops: [] },
			{ type: "widget.update", key: "k2", lines: ["more noise"] },
			{ type: "telemetry.update" },
		],
	},
];

describe("R1: deleted component files must not exist (hide != delete)", () => {
	for (const rel of DELETED_FILES) {
		test(`absent: components/${rel}`, () => {
			expect(existsSync(join(COMPONENTS, rel))).toBe(false);
		});
	}
});

describe("R2/R3: AppShell must not import or reference deleted surfaces", () => {
	const source = readFileSync(join(COMPONENTS, "AppShell.tsx"), "utf8");
	for (const token of FORBIDDEN_TOKENS) {
		test(`AppShell source lacks "${token}"`, () => {
			expect(source.includes(token)).toBe(false);
		});
	}
});

describe("R4/R5: waste frames never throw and never touch core state", () => {
	for (const row of WASTE_FRAME_ROWS) {
		test(row.name, () => {
			const before = seededState();
			const coreBefore = coreOf(before);
			let after = before;
			for (const frame of row.frames) {
				expect(() => {
					after = reduceWebState(after, frame);
				}).not.toThrow();
			}
			expect(coreOf(after)).toEqual(coreBefore);
			// Message log identity is the strongest no-touch witness.
			expect(after.messages).toBe(before.messages);
		});
	}
});

describe("falsification guard: suite must be able to go RED", () => {
	test("witness: currently-deleted set is non-trivially large", () => {
		// If someone empties DELETED_FILES to fake a pass, this fails.
		expect(DELETED_FILES.length).toBeGreaterThanOrEqual(12);
		expect(FORBIDDEN_TOKENS.length).toBeGreaterThanOrEqual(12);
	});
});

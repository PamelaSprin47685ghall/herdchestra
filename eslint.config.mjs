// Ticket Station Method architectural enforcement.
//
// AGENTS.md §2.1: Every Station and Domain function must be strictly synchronous
// (no async, no await, no for-await).
// AGENTS.md §3: Core and UI extensions stay 100% orthogonal; Domain points one way;
// Stations never import host/runtime code or each other.

const NO_ASYNC_FUNCTION_DECL = {
	selector: "FunctionDeclaration[async=true]",
	message: "Stations and domain modules must be synchronous. Move waits into a ticket (AGENTS.md §2.1).",
};

const NO_ASYNC_ARROW = {
	selector: "ArrowFunctionExpression[async=true]",
	message: "Stations and domain modules must be synchronous. Move waits into a ticket (AGENTS.md §2.1).",
};

const NO_ASYNC_FUNCTION_EXPR = {
	selector: "FunctionExpression[async=true]",
	message: "Stations and domain modules must be synchronous. Move waits into a ticket (AGENTS.md §2.1).",
};

const NO_AWAIT = {
	selector: "AwaitExpression",
	message: "Stations and domain modules never await. Return or hand off a ticket Promise instead (AGENTS.md §2.1).",
};

const NO_FOR_AWAIT = {
	selector: "ForOfStatement[await=true]",
	message: "Stations and domain modules never await. Move async loops into a ticket (AGENTS.md §2.1).",
};

const HOST_IMPORT_PATTERNS = [
	"../host/*",
	"../../host/*",
	"../../../host/*",
	"**/host/*",
	"@oh-my-pi/*",
];

const UI_IMPORT_PATTERNS = [
	"../ui/*",
	"../../ui/*",
	"../../../ui/*",
	"**/ui/*",
];

const CORE_IMPORT_PATTERNS = [
	"../core/*",
	"../../core/*",
	"../../../core/*",
	"**/core/*",
	"../index.mjs",
	"../../index.mjs",
];

export default [
	{
		ignores: [
			"node_modules/**",
			"web/node_modules/**",
			"web/dist/**",
			"web/.deer-flow-src/**",
			"vendor/**",
			"deer-flow/**",
		],
	},
	{
		files: [
			"src/core/station/**/*.mjs",
			"src/core/domain/**/*.mjs",
			"src/ui/station/**/*.mjs",
			"src/ui/domain/**/*.mjs",
		],
		languageOptions: {
			ecmaVersion: 2024,
			sourceType: "module",
		},
		rules: {
			"no-dupe-class-members": "error",
			"no-restricted-syntax": [
				"error",
				NO_ASYNC_FUNCTION_DECL,
				NO_ASYNC_ARROW,
				NO_ASYNC_FUNCTION_EXPR,
				NO_AWAIT,
				NO_FOR_AWAIT,
			],
		},
	},
	{
		files: ["src/core/**/*.mjs"],
		languageOptions: {
			ecmaVersion: 2024,
			sourceType: "module",
		},
		rules: {
			"no-restricted-imports": [
				"error",
				{
					patterns: [
						{
							group: [...HOST_IMPORT_PATTERNS, ...UI_IMPORT_PATTERNS],
							message: "Core code must stay host-free and orthogonal to the UI extension.",
						},
					],
				},
			],
		},
	},
	{
		// The 10.x public entry point re-exports the host activation function.
		files: ["src/host/**/*.mjs", "src/index.mjs"],
		languageOptions: {
			ecmaVersion: 2024,
			sourceType: "module",
		},
		rules: {
			"no-dupe-class-members": "error",
			"no-restricted-imports": [
				"error",
				{
					patterns: [
						{
							group: UI_IMPORT_PATTERNS,
							message: "Orchestration host extension must stay 100% orthogonal to src/ui/**.",
						},
					],
				},
			],
		},
	},
	{
		files: ["src/ui/**/*.mjs"],
		languageOptions: {
			ecmaVersion: 2024,
			sourceType: "module",
		},
		rules: {
			"no-dupe-class-members": "error",
			"no-restricted-imports": [
				"error",
				{
					patterns: [
						{
							group: [...CORE_IMPORT_PATTERNS, "../host/*", "../../host/*", "../../../host/*"],
							message: "UI extension must stay 100% orthogonal to src/core/** and src/host/**.",
						},
					],
				},
			],
		},
	},
	{
		files: ["src/core/domain/**/*.mjs"],
		languageOptions: {
			ecmaVersion: 2024,
			sourceType: "module",
		},
		rules: {
			"no-restricted-imports": [
				"error",
				{
					paths: [
						{
							name: "node:fs",
							message: "Domain modules are pure and synchronous; disk I/O belongs in the host layer.",
						},
						{
							name: "node:fs/promises",
							message: "Domain modules are pure and synchronous; disk I/O belongs in the host layer.",
						},
					],
					patterns: [
						{
							group: [
								...HOST_IMPORT_PATTERNS,
								...UI_IMPORT_PATTERNS,
								"../station/*",
								"../../station/*",
								"../tickets/*",
								"../../tickets/*",
								"../tools/*",
								"../../tools/*",
								"../engine.mjs",
							],
							message: "Domain layer points one way and cannot import stations, tickets, tools, engine, or host.",
						},
					],
				},
			],
		},
	},
	{
		files: ["src/core/station/**/*.mjs"],
		languageOptions: {
			ecmaVersion: 2024,
			sourceType: "module",
		},
		rules: {
			"no-restricted-imports": [
				"error",
				{
					paths: [
						{
							name: "node:fs",
							message: "Stations perform zero disk I/O; move I/O into host adapters or tickets.",
						},
						{
							name: "node:fs/promises",
							message: "Stations perform zero disk I/O; move I/O into host adapters or tickets.",
						},
					],
					patterns: [
						{
							group: [
								...HOST_IMPORT_PATTERNS,
								...UI_IMPORT_PATTERNS,
								"./steward-station.mjs",
								"./worker-station.mjs",
								"./*-station.mjs",
							],
							message: "Stations must not import host modules or each other (AGENTS.md §3 Rule 3).",
						},
					],
				},
			],
		},
	},
	{
		files: ["src/ui/domain/**/*.mjs"],
		languageOptions: {
			ecmaVersion: 2024,
			sourceType: "module",
		},
		rules: {
			"no-restricted-imports": [
				"error",
				{
					paths: [
						{ name: "node:fs", message: "UI domain modules perform zero disk I/O." },
						{ name: "node:fs/promises", message: "UI domain modules perform zero disk I/O." },
						{ name: "node:http", message: "UI domain modules perform zero network I/O." },
						{ name: "node:child_process", message: "UI domain modules perform zero process I/O." },
					],
					patterns: [
						{
							group: [
								...CORE_IMPORT_PATTERNS,
								...HOST_IMPORT_PATTERNS,
								"../station/*",
								"../tickets/*",
								"../runtime/*",
								"../wiring.mjs",
								"../hooks.mjs",
							],
							message: "UI domain layer points one way and stays host-free and pure.",
						},
					],
				},
			],
		},
	},
	{
		files: ["src/ui/station/**/*.mjs"],
		languageOptions: {
			ecmaVersion: 2024,
			sourceType: "module",
		},
		rules: {
			"no-restricted-imports": [
				"error",
				{
					paths: [
						{ name: "node:fs", message: "UI stations perform zero disk I/O." },
						{ name: "node:fs/promises", message: "UI stations perform zero disk I/O." },
						{ name: "node:http", message: "UI stations perform zero network I/O." },
						{ name: "node:child_process", message: "UI stations perform zero process I/O." },
					],
					patterns: [
						{
							group: [
								...CORE_IMPORT_PATTERNS,
								...HOST_IMPORT_PATTERNS,
								"../runtime/*",
								"../tickets/*",
								"../wiring.mjs",
								"../hooks.mjs",
								"./bridge-station.mjs",
								"./manager-station.mjs",
								"./*-station.mjs",
							],
							message: "UI stations must not import runtime/tickets/host or each other (AGENTS.md §3 Rule 3).",
						},
					],
				},
			],
		},
	},
	{
		files: ["src/shared/**/*.mjs"],
		languageOptions: {
			ecmaVersion: 2024,
			sourceType: "module",
		},
		rules: {
			"no-dupe-class-members": "error",
			"no-restricted-imports": [
				"error",
				{
					patterns: [
						{
							group: ["node:*", "@oh-my-pi/*", "../core/*", "../host/*", "../ui/*"],
							message: "src/shared/** must stay pure isomorphic ESM with zero Node/host dependencies.",
						},
					],
				},
			],
		},
	},
	{
		files: ["scripts/**/*.mjs", "tests/**/*.mjs"],
		languageOptions: {
			ecmaVersion: 2024,
			sourceType: "module",
		},
		rules: {
			"no-dupe-class-members": "error",
		},
	},
];

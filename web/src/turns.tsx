import { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { MessagesSquareIcon, MonitorIcon, MoonIcon, PlayIcon, SquareIcon, SmartphoneIcon, SunIcon } from "lucide-react";
import { TooltipProvider } from "@herd/deer-flow-ui/ui/tooltip";
import { DELIVERY_LABELS } from "./lib/composer-action";
import { ComposerDock } from "./components/ComposerDock";
import { ConversationView } from "./components/ConversationView";
import { InteractionInline } from "./components/InteractionInline";
import { isRecord } from "./protocol/guards";
import { createInitialWebState, reduceWebState, selectModelKey } from "./protocol/store";
import type { ModelRef } from "./protocol/types";

// An opt-in local exercise for the real reading and composing surfaces.
// Deliberately no bridge, persistence, credentials or model requests.
type ExampleTurn = [prompt: string, reply: string, steering?: boolean];
const examples: ExampleTurn[] = [
	["想给项目加一个文件搜索框，从哪儿开始？", "先把搜索范围定在当前项目。输入文件名时，在输入框下面显示匹配的路径，选中后就能打开文件。"],
	["名字一样的文件怎么区分？", "把文件名放在第一行，用小一号的字显示目录。比如两个 `index.ts` 分别显示 `src/client` 和 `src/server`，不用猜打开的是哪一个。"],
	["来一个简单的排序规则。", "按下面的顺序排列结果。\n\n1. 文件名完全匹配\n2. 文件名开头匹配\n3. 文件名中间匹配\n4. 只有目录匹配\n\n同一档里，最近打开过的文件排在前面。"],
	["先用这几个文件试一下。", "输入 `app` 后，**app.ts** 排第一，后面是 **AppShell.tsx** 和 **my-app.css**。"],
	["把键盘操作也考虑进去。", "按 **↑** 和 **↓** 选中结果，按 **Enter** 打开文件。按 **Esc** 收起结果列表，焦点回到搜索框。"],
	["怎么避免每敲一个字就发一次请求？", "用户停顿 150 毫秒再发起查询。每次输入变化都取消上一次计时，已经发出的请求也可以取消。\n\n如果旧请求在新结果之后才返回，只显示最后一次查询的结果。"],
	["我还想要一份完整的验收清单，特别是中文输入的情况。", "### 键盘和焦点\n\n- 打开搜索面板，光标落在搜索框。\n- 上下方向键移动选中项，不滚动背后的文档。\n- 打开文件后，焦点落入编辑器。\n\n### 中文输入\n\n- 拼音输入期间，候选词跟随输入法。\n- 按回车确认候选词时，列表保留在原处。\n- 输入完成后，只用确认的中文查询一次。\n\n### 结果顺序\n\n- 输入相同查询时，排序保持稳定。\n- 同名文件始终展示足以区分它们的目录。\n- 旧请求晚到时，当前列表不被覆盖。\n\n### 空结果和异常\n\n- 没有匹配文件时，保留搜索词。\n- 索引正在刷新时，继续显示上次的结果。\n- 查询失败时，提供可直接点击的重试按钮。"],
	["补充一下，移动端也要能用。", "手机上可以把搜索框固定在顶部，列表随页面滚动。打开软键盘后，让选中项留在可视区域内。", true],
	["长路径在窄屏上会挤到一起吧？", "优先保留文件名和最后一级目录，把中间的路径缩成省略号。例如 `src/…/settings/index.ts`。"],
	["还有哪些情况容易漏？", "可以再试两种情况。\n\n**连续输入又清空**时，过期结果不应重新出现。\n\n**快速切换项目**时，上个项目的文件不应留在搜索列表里。"],
	["这两次测试怎么保证可比？", "固定同一批 10 万个文件和 100 条查询，预热索引后按相同顺序回放。两次都记录查询耗时和进程峰值内存。"],
	["先测文件搜索，留个基线。", "| 测试 | P50 | P95 | 峰值内存 |\n| :--- | ---: | ---: | ---: |\n| 基线 | 168 ms | **428 ms** | 96 MB |"],
	["最慢的那些查询，时间花在哪里？", "主要花在排序上。短关键词可能命中上万条路径，界面最终只显示前 50 条。\n\n### 一次查询做了什么\n\n1. 拆分目录和文件名，统一处理分隔符。\n2. 扫描索引，结合文件名、目录和最近打开时间打分。\n3. 对全部候选项排序，然后截取前 50 条。\n\n### 怎么验证\n\n分别输入 `index.ts` 和 `in`。后者可能同时命中文件名、目录和扩展名，候选数会迅速增加。\n\n把扫描和排序分别计时，记录每条查询的候选总数和排序后前 50 个文件的 ID。再和优化版本逐条核对结果。\n\n### 建议\n\n只维护当前最好的 50 条结果，最后按展示顺序排好。相同分数的文件保留原始顺序。"],
	["只改排序，不改变匹配规则。\n\n- 保留同分项目的原始顺序\n- 同名文件仍要显示上一级目录\n- 长路径只缩短中间的目录\n- 返回结果仍然限制在前 50 项\n\n复测前先确认这四点，再对比两次的耗时。", "限制候选集大小后，用原始序号处理同分的情况。回放同名、同分和长路径样本，逐条对比前 50 项和显示顺序。"],
	["插一句，首次创建索引的时间算进来了吗？", "**两次都不计首次索引。** 两轮都在索引预热后回放同一组查询。首次索引需要单独计时。", true],
	["复测前先确认输入完全一样。", "文件集合、查询顺序和预热方式一致。两次都取前 50 条，检查过的同名文件仍显示上一级目录。"],
	["按刚才的条件再跑一次。", "| 测试 | P50 | P95 | 峰值内存 |\n| :--- | ---: | ---: | ---: |\n| 复测 | 104 ms | **182 ms** | 112 MB |"],
	["这次优化值得保留吗？", "P95 从 428 ms 降到了 182 ms，峰值内存多用 16 MB。在内存预算允许的设备上可以保留。以上均为本地示例数据。"],
	["按返回键会丢掉搜索内容吗？", "从文件预览返回后，恢复上次的关键词、选中行和滚动位置。这样可以接着比较下一个结果。"],
	["搜索框要显示最近打开的文件吗？", "可以在关键词为空时显示最近打开的五个文件。开始输入后，换成当前查询的结果。"],
	["如果文件重命名了呢？", "收到重命名通知就更新这条记录的路径。文件已删除时，把它从最近列表里移除。"],
	["用键盘怎么快速回到第一条结果？", "当焦点在结果列表里时按 **Home**。焦点还在输入框内时，保留原有的光标移动规则。"],
	["能给我一条很短的测试流程吗？", "输入 `index`，选中第二项，打开后返回。确认关键词还在，选中的仍是第二项。"],
	["再加一条手机测试。", "在窄屏上打开软键盘，选中一个长路径，再收起键盘。检查文件名是否完整、选中项是否仍然可见。"],
];

const models: ModelRef[] = [
	{ provider: "ZProxy", id: "ember", name: "Muse Ember 1.1 via ZProxy" },
	{ provider: "Local", id: "swift", name: "Swift · 示例模型" },
	{ provider: "Local", id: "long", name: "Studio Long Context · 示例模型" },
];
const levels = ["low", "medium", "high"];
const folders = ["/work/playground", "/work/client", "/work/server"];
const block = (text: string) => ({ type: "text", text });

declare const __DEMO_FORM__: Record<string, unknown>;
const demoForm = {
	id: "demo-form",
	kind: "formDialog",
	payload: { title: "表单", form: __DEMO_FORM__ },
};
const demoAsk = {
	id: "demo-ask",
	kind: "askDialog",
	payload: {
		title: "需要你的回答",
		questions: [
			{
				id: "scope", question: "默认在哪个范围内搜索文件？", recommended: 0,
				options: [
					{ label: "当前项目", description: "只搜索当前工作目录，结果更集中。" },
					{ label: "所有已打开的项目" },
				],
			},
			{
				id: "details", question: "搜索结果还要显示哪些信息？", multi: true,
				options: [{ label: "相对路径" }, { label: "最近修改时间" }],
			},
		],
	},
};

function Example() {
	const [slot, setSlot] = useState<HTMLDivElement | null>(null);
	const [dark, setDark] = useState(false);
	const [narrow, setNarrow] = useState(false);
	const [running, setRunning] = useState(false);
	const [model, setModel] = useState(models[0]);
	const [effort, setEffort] = useState("low");
	const [cwd, setCwd] = useState(folders[0]);
	const [modes, setModes] = useState<Record<string, string>>({});
	const [turns, setTurns] = useState(examples);
	const [failures, setFailures] = useState<Set<number>>(new Set());
	const [question, setQuestion] = useState<typeof demoForm | typeof demoAsk | null>(null);
	const asking = question !== null;
	const [answer, setAnswer] = useState("");

	const state = useMemo(() => {
		const messages = turns.flatMap(([prompt, reply, steering], index) => [
			{ id: "user-" + index, role: "user", text: prompt, blocks: [block(prompt)], steering },
			...(index === 3 ? [
				{ id: "check", role: "assistant", blocks: [{ type: "toolCall", id: "files", name: "read", args: { path: "sample/files.txt" }, status: "completed" }] },
				{ id: "result", role: "toolResult", toolCallId: "files", toolName: "read", blocks: [block("app.ts\nAppShell.tsx\nmy-app.css")] },
			] : []),
			failures.has(index)
				? { id: "reply-" + index, role: "assistant", isError: true, replyFailure: "network", blocks: [] }
				: { id: "reply-" + index, role: "assistant", blocks: [block(reply)] },
		]);
		return reduceWebState(createInitialWebState(), {
			type: "snapshot",
			payload: { session: { id: "example", title: "文件搜索" }, meta: { busy: false }, messages },
		});
	}, [turns, failures]);

	return (
		<TooltipProvider>
			<main className="bg-background text-foreground flex h-dvh flex-col overflow-hidden" data-narrow={narrow}>
				<header data-slot="workspace-header" className="flex shrink-0 items-center border-b">
					<span className="demo-label flex shrink-0 items-center gap-1.5 text-sm font-medium" title="不调用真实模型，刷新后重置">
						<MessagesSquareIcon className="size-4" />本地模拟
					</span>
					<div className="relative flex min-w-0 flex-1 items-center" data-slot="turn-pager-slot" ref={setSlot} />
					{[demoForm, demoAsk].map(item => (
						<button key={item.id} type="button" className="clearlooks-btn demo-run" aria-expanded={question === item}
							disabled={running || failures.has(turns.length - 1)}
							onClick={() => {
								setAnswer("");
								setQuestion(question === item ? null : item);
							}}>{item === demoForm ? "三选一" : "模拟提问"}</button>
					))}
					<button type="button" className="clearlooks-btn demo-run" disabled={asking || running || failures.has(turns.length - 1)}
						onClick={() => {
							setFailures(previous => new Set(previous).add(turns.length));
							setTurns(previous => [...previous, ["能再检查一次连接吗？", "模拟重试成功，回复已恢复。没有向模型发送数据。"]]);
						}}>模拟失败</button>
					<button type="button" className="clearlooks-btn demo-run" aria-pressed={running} disabled={asking}
						title="体验运行中的停止、打断、引导、择机和排队，仅在本页模拟" onClick={() => setRunning(!running)}>
						{running ? <SquareIcon className="size-3.5" /> : <PlayIcon className="size-3.5" />}
						{running ? "结束模拟" : "模拟运行"}
					</button>
					<button type="button" className="clearlooks-btn demo-width" aria-label={narrow ? "恢复宽屏" : "试用窄屏"}
						title={narrow ? "恢复宽屏" : "试用窄屏"} onClick={() => setNarrow(!narrow)}>
						{narrow ? <MonitorIcon className="size-4"/> : <SmartphoneIcon className="size-4"/>}
					</button>
					<button type="button" className="clearlooks-btn" title="切换主题" aria-label="切换主题" onClick={() => {
						document.documentElement.classList.toggle("dark", !dark);
						setDark(!dark);
					}}>
						{dark ? <SunIcon className="size-4"/> : <MoonIcon className="size-4"/>}
					</button>
				</header>
				<ConversationView messages={state.messages} toolExecutions={state.toolExecutions}
					onRetryReply={async text => {
						if (text !== "/retry") return;
						setFailures(previous => {
							const next = new Set(previous);
							next.delete(turns.length - 1);
							return next;
						});
					}}
					hasPendingInteraction={asking}
					streaming={running} pagerSlot={slot} submitSeq={turns.length - examples.length} />
				{asking && (
					<InteractionInline items={[question]} errors={{}} connected onRespond={(_, payload) => {
						setQuestion(null);
						if (isRecord(payload.data) && typeof payload.data.sort === "string") {
							setAnswer(payload.data.sort);
							return;
						}
						if (payload.cancelled || !Array.isArray(payload.answers)) return;
						const summary = payload.answers.filter(isRecord).map(item => [
							...(Array.isArray(item.selectedOptions) ? item.selectedOptions : []), item.customInput,
						].filter(Boolean).join("、")).join(" · ");
						setAnswer(summary);
					}} />
				)}
				{answer && (
					<div role="status" className="demo-answer text-muted-foreground flex items-center gap-2 px-4 py-2 text-sm">
						<span>本地模拟已提交 · {answer}</span>
						<button type="button" className="clearlooks-btn shrink-0" onClick={() => setAnswer("")}>关闭</button>
					</div>
				)}
				<ComposerDock
					hasPendingInteraction={asking}
					draft={state.draft}
					modelKey={selectModelKey(model)}
					models={models}
					thinkingLevel={effort}
					thinkingLevels={levels}
					modes={modes}
					streaming={running}
					working={null}
					disabled={false}
					connected
					capabilities={null}
					queue={state.queue}
					completion={state.completion}
					history={turns.map(([prompt]) => prompt)}
					cwd={cwd}
					candidateCwds={folders.filter((path) => path !== cwd)}
					onKeys={() => {}}
					onDraft={() => {}}
					onAbort={() => setRunning(false)}
					onSubmit={async (text, mode, files) => {
						setAnswer("");
						const selected = models.find(item => text === "/model " + selectModelKey(item) || text === "/models " + selectModelKey(item));
						if (selected && !files?.length && mode === "default") {
							setModel(selected);
							return;
						}
						const action = mode && mode !== "default" ? DELIVERY_LABELS[mode] : "发送";
						const prompt = [text, ...(files ?? []).map((file) => "附件 · " + file.name)].filter(Boolean).join("\n");
						const reply = `已在本页模拟${action}。所选模型为 ${model.name}，思考强度为 ${effort}。未向模型发送数据。`;
						setTurns((previous) => [...previous, [prompt, reply, mode === "steer"]]);
						setRunning(false);
					}}
					onModel={(provider, id) => {
						const choice = models.find((item) => item.provider === provider && item.id === id);
						if (choice) setModel(choice);
					}}
					onThinking={setEffort}
					onMode={(mode, action) => setModes((m) => ({ ...m, [mode]: action === "enter" ? "active" : "inactive" }))}
					onMoveDirectory={async (path) => setCwd(path)}
				/>
			</main>
		</TooltipProvider>
	);
}

createRoot(document.getElementById("root")!).render(<Example />);

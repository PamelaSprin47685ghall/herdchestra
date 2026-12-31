import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { SessionMenuItems, SessionTitleMenu } from "../../web/src/components/SessionMenu";

// Use the same React and Radix contexts as the web components.
const fromWeb = name => import(Bun.resolveSync(name, resolve(import.meta.dir, "../../web")));
const { createElement: h } = await fromWeb("react");
const { renderToStaticMarkup: render } = await fromWeb("react-dom/server");
const Menu = await fromWeb("@radix-ui/react-dropdown-menu");
const actions = { placement: "normal", unread: false, onPlace() {}, onMark() {}, rename() {} };

test("the conversation name opens a menu and leaves the project out of the header", () => {
	const session = { id: "one", title: "Notes / 2026" };
	const header = render(h(SessionTitleMenu, { session, cwd: "/work/example", projectName: "My project", actions }));
	expect(header).toContain('aria-haspopup="menu"');
	expect(header).toContain('aria-expanded="false"');
	expect(header).toContain(">Notes / 2026<");
	expect(header).not.toContain("My project");
	expect(header).not.toContain("example");
	expect(header).not.toContain("重命名");
	expect(render(h(SessionTitleMenu, { session: { id: "two" }, cwd: null }))).toContain("未命名会话");
	expect(render(h(SessionTitleMenu, { cwd: null }))).not.toContain("<button");
});

test("shared conversation menu follows placement and unread state and omits unavailable actions", () => {
	function labels(list) {
		const markup = render(h(Menu.Root, { open: true }, h(Menu.Content, null,
			h(SessionMenuItems, { sessionId: "one", actions: list, onRename: list && (() => {}) }))));
		return markup.split(/<[^>]+>/).filter(Boolean);
	}
	expect(labels(actions)).toEqual(["置顶", "标为未读", "重命名", "复制会话链接", "归档"]);
	expect(labels({ ...actions, placement: "pinned", unread: true })).toEqual(expect.arrayContaining(["取消置顶", "标为已读"]));
	expect(labels({ ...actions, placement: "archived" })).toContain("取消归档");
	expect(labels(undefined)).toEqual(["复制会话链接"]);
});

# Herdchestra 8.5.15

Clean-break redesign of subagent tabs and the top header bar in the Web Workbench:

- `SubagentView` removes the nested card wrapper and renders `ConversationView` full-viewport, sharing the main session's `TurnPager` slot when content is loaded; loading, offline, and empty states use a compact centered Clearlooks status card.
- `TopHeader` adds role icons (`scout`/`qa`/`devops`/`side`), distinct running vs. completed indicators, overflow fade masks and scroll buttons, automatic `scrollIntoView`, and `ArrowLeft`/`ArrowRight`/`Home`/`End` keyboard navigation.
- Refined active tab styling to a raised Clearlooks tab surface with a bottom `var(--brand)` indicator bar instead of a heavy solid primary button, eliminating the conflicting `data-active`/`data-primary` shadow rules.
- `TopHeader` now observes actual `pagerSlot` contents via `MutationObserver` so the tablist expands to full available width whenever no `TurnPager` is rendered.
- When viewing a subagent tab, the right side shows that subagent's role, status, tool count, and tokens (collapsing to a compact dot indicator below `sm` to preserve tab readability on narrow screens) instead of the main session's mode badges and context meter.

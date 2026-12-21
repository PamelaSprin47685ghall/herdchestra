# Herdchestra 8.5.4

Keeps `advise` and `blog` strictly complementary while isolating their delivery
channels:

- A criticizer's `blog` broadcast now excludes its own teammate (the session it
  advises), delivering updates only to other live solvers and other criticizers
  in the same root session.
- `BlogStation.broadcast(sourceKey, change)` forwards `sourceKey` to
  `broadcastToSolvers(payload, sourceKey)`, and `queueSolverBlogBroadcast`
  accepts an optional `excludeSession` parameter wired from
  `sourceKey?.[BLOGGER_SLOT]?.session`.
- Updated the `blog` tool description, criticizer prompts (`BLOGGER_DUTY`,
  `BLOGGER_REVIEW_REMINDER`), and `README.md` so the distinction is explicit:
  broadcasts are for others; `advise` is for your teammate.

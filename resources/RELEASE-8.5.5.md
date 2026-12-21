# Herdchestra 8.5.5

Allows `blog()`'s `keep` list to revive previously dropped entries as a
last-resort recovery for accidental drops:

- `parseBlogJsonl` treats the latest line for an `id` as authoritative
  (`removed: 0` can revive an earlier `removed: 1`) and retains the byte offset
  of canonical `removed: 1` lines.
- `patchRemoved(offset, removed = true)` flips the single `removed` byte in
  place in both directions (`'0' -> '1'` and `'1' -> '0'`).
- `BlogStation.drop()` preserves canonical offsets, `BlogStation.revive(id)`
  restores removed entries (in place when canonical, or by appending a
  canonical `removed: 0` line otherwise) and broadcasts `op: "append"` to other
  criticizers and other solvers (still excluding the author's own teammate).
- `BlogStation.update()` revives any removed id listed in `keep` and returns
  `revived` alongside `dropped`.
- Prompts, tool descriptions, and `README.md` emphasize that revival is strictly
  a last-resort safeguard against accidents—not permission to drop carelessly or
  defer fixes, because compaction erases dropped entries from memory.

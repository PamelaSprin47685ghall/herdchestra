---
name: blog
description: Read the shared SSOT blog (.agents/blog/<id>.jsonl) with jq — full listing or grep-style search. Never raw-read blog files.
---

# Reading the SSOT blog

Background bloggers (advisors promoted to bloggers) keep a shared q&a list that
states the single source of truth of the conversation. It lives in
`.agents/blog/<id>.jsonl`, where `<id>` is the root session id. The main session
and its subagents share one file. Each line is one entry:

```json
{"id":12,"q":"Which store holds sessions?","a":"SQLite file data/sessions.db.","removed":0}
```

`removed: 1` means the entry was dropped. Dropped rows stay in the file.

## Rules

- **Never** raw-read a blog file with `read`. The read is refused because it
  shows dropped rows and JSON noise.
- Always filter `select(.removed==0)`.
- You usually do not need to read the blog. Your system prompt has the snapshot
  from the latest compaction. Read the file only when you need the live state.
- Do not edit blog files. Only bloggers change them, with `BlogAppend` / `BlogDrop`.

## Find the file

```bash
ls -t .agents/blog/*.jsonl | head -1
```

## Full listing (live entries only)

```bash
jq -r 'select(.removed==0) | "#\(.id) Q: \(.q)\n    A: \(.a)"' .agents/blog/<id>.jsonl
```

Compact form, one entry per line:

```bash
jq -c 'select(.removed==0) | {id,q,a}' .agents/blog/<id>.jsonl
```

## grep-style search (case-insensitive regex on q and a)

```bash
jq -r --arg re 'session|sqlite' \
  'select(.removed==0) | select((.q + "\n" + .a) | test($re; "i")) | "#\(.id) Q: \(.q)\n    A: \(.a)"' \
  .agents/blog/<id>.jsonl
```

Search only questions: change the filter to `select(.q | test($re; "i"))`.

## One entry by serial number

```bash
jq -c --argjson id 12 'select(.id==$id and .removed==0)' .agents/blog/<id>.jsonl
```

## Count live entries

```bash
jq -s 'map(select(.removed==0)) | length' .agents/blog/<id>.jsonl
```

# Herdchestra 8.5.3

Continues the 8.5.2 mainline (the 8.5.2.a experiment is not carried forward).

The `blog()` tool replaces its `drop` parameter with a required `keep` whitelist:
every currently active entry omitted from `keep` is dropped in the same call
(`keep: []` drops all existing entries), and the newly appended entry always
survives. Underlying `BlogStation.drop(id)`, JSONL `removed` flags, and
`op="drop"` broadcasts are unchanged.

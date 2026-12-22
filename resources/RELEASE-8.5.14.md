# Herdchestra 8.5.14

Per-turn capability receipts no longer inject `blog_active` or `todo_budget`
fields, so charging a todo no longer re-emits the full receipt on every turn.
Each chargeable tool result now ends with just the charged todo's remaining
points (`Todo T3 remaining: 24.`); free and nested calls stay unchanged.

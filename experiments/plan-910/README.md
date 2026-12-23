A TODO item adds one optional field: budget. A ledger PUT can also record a historical observation, outside the item body. There is no separate tool, automatic charge, or replenishment. Example:
```json
{"op":"PUT","path":"/todo/invoice/check","body":{"text":"Check totals","budget":5}}
{"op":"PUT","path":"/todo/invoice/check","body":{"text":"Check totals"},"observation":{"id":"r1","amount":7,"for":"/todo/invoice/check"}}
```
GET /todo/invoice/check still shows budget 5; GET /todo shows the receipt and an exception for 2 points. Omit for to record unattributed work. Repeating an observation ID does not count it twice. Revising an estimate does not recompute historical shortfalls. A task path identifies its history across rename of its text or deletion/recreation; choose a different path for unrelated work.

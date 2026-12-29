# MCP list tools: paging for clients

Every MCP list tool pages (#9340, `cor:api:120:04`; wording polish #9395). `limit` is an integer clamped to 1-200 (default 20); `offset` is floored at 0.

- **A single call on a list of 21 to 199 rows prints 20 rows plus a `[cut]` line**, not the whole list. Earlier versions printed such a list whole. The `[cut]` line names the next offset (`send offset: B for the next page`); the last page of a walk ends with `[end]`. A list that fits on the first page prints without either line.
- A client that wants everything walks the pages until no `[cut]` line is left, or sends `limit: 200` and follows `[cut]`.
- An `offset` past the end of a non-empty list answers with the total (`1 entry` for a total of 1) and the highest offset to send.
- The total counts only the rows the caller may read.

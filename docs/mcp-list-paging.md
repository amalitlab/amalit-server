# MCP list tools: paging for clients

Every MCP list tool pages (#9340, `cor:api:120:04`; wording polish #9395). `limit` is an integer clamped to 1-200 (default 20); `offset` is floored at 0.

- **A single call on a list of more than 20 rows prints 20 rows plus a `[cut]` line**, not the whole list. The `[cut]` line names the next offset (`send offset: B for the next page`); the last page of a walk ends with `[end]`. A list that fits on the first page prints without either line.
- A client that wants everything walks the pages until no `[cut]` line is left, or sends `limit: 200` and follows `[cut]`.
- An `offset` past the end of a non-empty list answers with the total and the line `offset N is past the end of this list (T entries); send an offset below T.` (T is the total; the noun follows the tool). The tools that use `pastEndLine` say `1 entry` for a total of 1 (#9395). Two tools write the line themselves and keep the plural: the node listing says `this listing (1 entries)` and the scope list says `(1 scopes)`.
- The total counts only the rows the caller may read.

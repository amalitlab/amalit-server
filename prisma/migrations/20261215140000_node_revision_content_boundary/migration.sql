-- #6235 (D3 of #5431; hrn:node:hadronmemory.com:specs:cor:dmo:130:09, hrn:node:hadronmemory.com:specs:cor:dmo:060:04;
-- re-gate comment 7727881038, option B): each history row records the node's content boundary as it stood when the row
-- was captured, before the edit that replaced it (`nodes.content_rev_seq`, #1611): the last revision at or before this
-- one that changed the title, abstract or content. A signature made at revision R then covers a row by that row's own
-- boundary (<= R), so automatic pruning of an older row, the signed one included, never ends the signature's coverage.
--
-- EXPAND, additive and nullable: the previous image neither reads nor writes the column, and every existing row keeps
-- NULL, which the reader treats as "no boundary recorded" (the gap-free history walk, as before). No backfill, no
-- default, no constraint, no data check; a value above the row's own `rev_no` is read as no value. Nothing to contract.
ALTER TABLE "node_revisions" ADD COLUMN IF NOT EXISTS "content_rev_seq" INTEGER;

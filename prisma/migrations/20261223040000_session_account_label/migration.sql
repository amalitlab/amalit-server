-- #7987 (account usage S2): the subscription account a session runs on, recorded once at its start (Holger's QWL answer A;
-- the DRAFT rule proposed as cor:agt:140:06). Additive and nullable with no default: a catalog-only change, no table rewrite
-- and no refusal path. Expand-safe: the previous image never reads or writes the column. No backfill: earlier sessions stay
-- null and their use is reported under no account.
ALTER TABLE "sessions" ADD COLUMN "account_label" VARCHAR(64);

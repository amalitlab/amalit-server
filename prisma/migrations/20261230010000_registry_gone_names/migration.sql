-- amalit-server#8938 (S14, item 1): the names of accounts this server held at the registry and then deleted.
CREATE TABLE IF NOT EXISTS "registry_gone_names" (
  "name" TEXT NOT NULL,
  "seeded" BOOLEAN NOT NULL DEFAULT false,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "registry_gone_names_pkey" PRIMARY KEY ("name")
);

-- Accounts deleted before the marker existed: user names released after this server's first stored receipt. It also takes
-- names renamed away, which is the safe direction (an extra name goes to the operator's review). With no stored receipt
-- the subquery is NULL and no row is added.
INSERT INTO "registry_gone_names" ("name", "seeded")
SELECT p."name", true FROM "principals" p
WHERE p."kind" = 'user' AND p."status" = 'released'
  AND p."released_at" > (SELECT min(r."stored_at") FROM "registry_receipts" r)
ON CONFLICT ("name") DO NOTHING;

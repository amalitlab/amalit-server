-- #9739 part 3 (cor:dmo:140:05, QASN = b): who held a worker when it asked a private question. A new table only, so the previous server
-- version (which does not know it) keeps running on the new schema; the new version writes a row per private worker ask, in the ask's
-- own transaction. No question that exists today gets a row (nothing is back-filled): its holder is unknown, so it is closed to holders.

CREATE TABLE "private_question_holders" (
    "node_id" TEXT NOT NULL,
    "holder_user_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "private_question_holders_pkey" PRIMARY KEY ("node_id")
);

ALTER TABLE "private_question_holders" ADD CONSTRAINT "private_question_holders_node_id_fkey" FOREIGN KEY ("node_id") REFERENCES "nodes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

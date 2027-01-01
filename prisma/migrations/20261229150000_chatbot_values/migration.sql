-- amalit-server#6332 Slice A (A1): the chatbot's saved values. A new, empty table and three new enums; nothing reads or writes
-- them yet (A2 to A5 build on them).
-- expand-safe: the previous image runs against this schema. It adds a table and enums it never names, and changes no
-- existing column, constraint or trigger. Rollback: the previous image ignores the table; dropping it is a later contract step.
-- prod-preflight: not needed to refuse on data: the table is created empty, so there is no row for a CHECK or a unique to meet.

-- CreateEnum
CREATE TYPE "ChatbotValueScope" AS ENUM ('APP', 'TASK', 'CHANNEL');

-- CreateEnum
CREATE TYPE "ChatbotValueShape" AS ENUM ('SINGLE', 'LOG', 'LIST_ITEM');

-- CreateEnum
CREATE TYPE "ChatbotValueWriter" AS ENUM ('AGENT', 'APP_KEY');

-- CreateTable
CREATE TABLE "chatbot_values" (
    "id" TEXT NOT NULL,
    "app_id" TEXT NOT NULL,
    "scope" "ChatbotValueScope" NOT NULL,
    "task_id" TEXT,
    "channel_id" TEXT,
    "memory_id" TEXT,
    "user_id" TEXT,
    "key" TEXT NOT NULL,
    "item_key" TEXT,
    "shape" "ChatbotValueShape" NOT NULL DEFAULT 'SINGLE',
    "shared" BOOLEAN,
    "value" JSONB NOT NULL,
    "is_encrypted" BOOLEAN NOT NULL DEFAULT false,
    "log_next_seq" INTEGER,
    "written_by_kind" "ChatbotValueWriter" NOT NULL,
    "written_by_agent_id" TEXT,
    "written_by_worker_id" TEXT,
    "source_channel_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by" TEXT,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "updated_by" TEXT,

    CONSTRAINT "chatbot_values_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "chatbot_values_app_id_idx" ON "chatbot_values"("app_id");

-- CreateIndex
CREATE INDEX "chatbot_values_channel_id_idx" ON "chatbot_values"("channel_id");

-- CreateIndex
CREATE INDEX "chatbot_values_memory_id_idx" ON "chatbot_values"("memory_id");

-- CreateIndex
CREATE INDEX "chatbot_values_user_id_idx" ON "chatbot_values"("user_id");

-- AddForeignKey
ALTER TABLE "chatbot_values" ADD CONSTRAINT "chatbot_values_app_id_fkey" FOREIGN KEY ("app_id") REFERENCES "apps"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chatbot_values" ADD CONSTRAINT "chatbot_values_channel_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "channels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chatbot_values" ADD CONSTRAINT "chatbot_values_memory_id_fkey" FOREIGN KEY ("memory_id") REFERENCES "memories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chatbot_values" ADD CONSTRAINT "chatbot_values_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- prisma/chatbot-value-invariants.sql, verbatim:
-- amalit-server#6332 Slice A (A1): the chatbot's saved values (`chatbot_values`). One source, shipped verbatim by migration
-- 20261229150000_chatbot_values (pinned by src/modules/platform/lib/chatbotValues/chatbotValueTable6332.test.ts). Every
-- statement is idempotent. After worker-reference-invariants.sql, whose fence function the trigger uses.

-- The place a value is narrowed to (hrn:node:hadronmemory.com:specs:cor:cht:010:02). APP: the whole App, or with memory_id
-- the whole memory it is kept with, where only a value about a person may be saved (an `app.` value is read there, never
-- saved). TASK: one task, only in the App's shared memory, so never kept with a memory. CHANNEL: one chat.
ALTER TABLE chatbot_values DROP CONSTRAINT IF EXISTS chk_chatbot_value_place;
ALTER TABLE chatbot_values ADD CONSTRAINT chk_chatbot_value_place CHECK (
  CASE scope
    WHEN 'APP' THEN task_id IS NULL AND channel_id IS NULL AND (memory_id IS NULL OR user_id IS NOT NULL)
    WHEN 'TASK' THEN task_id IS NOT NULL AND channel_id IS NULL AND memory_id IS NULL
    WHEN 'CHANNEL' THEN channel_id IS NOT NULL AND task_id IS NULL
  END
);

-- A key and an item key obey the slug rules of cor:urn:010:01 without the dot (a handle or key holds no dot): letters,
-- digits, '_' and '-', a letter or digit at each end, at most 64 characters. `user` is never a key, in any case: directly
-- after a word it names a person.
ALTER TABLE chatbot_values DROP CONSTRAINT IF EXISTS chk_chatbot_value_key;
ALTER TABLE chatbot_values ADD CONSTRAINT chk_chatbot_value_key CHECK (
  key ~ '^[A-Za-z0-9]([A-Za-z0-9_-]{0,62}[A-Za-z0-9])?$' AND lower(key) <> 'user'
);
ALTER TABLE chatbot_values DROP CONSTRAINT IF EXISTS chk_chatbot_value_item_key;
ALTER TABLE chatbot_values ADD CONSTRAINT chk_chatbot_value_item_key CHECK (
  item_key IS NULL OR item_key ~ '^[A-Za-z0-9]([A-Za-z0-9_-]{0,62}[A-Za-z0-9])?$'
);

-- The shape: an item of a list has its key and nothing else does; a log carries the next sequence number it hands out
-- (numbers are never reused, so it only grows), and nothing else carries one.
ALTER TABLE chatbot_values DROP CONSTRAINT IF EXISTS chk_chatbot_value_shape;
ALTER TABLE chatbot_values ADD CONSTRAINT chk_chatbot_value_shape CHECK (
  (shape = 'LIST_ITEM') = (item_key IS NOT NULL)
  AND (shape = 'LOG') = (log_next_seq IS NOT NULL)
  AND (log_next_seq IS NULL OR log_next_seq >= 1)
);

-- Only a value about a person has a share setting (D-2026-12-13-002); the other forms have none.
ALTER TABLE chatbot_values DROP CONSTRAINT IF EXISTS chk_chatbot_value_shared;
ALTER TABLE chatbot_values ADD CONSTRAINT chk_chatbot_value_shared CHECK ((user_id IS NULL) = (shared IS NULL));

-- The writer: an Agent (its Worker when one is seated) or the App with its key, which names no Agent or Worker.
ALTER TABLE chatbot_values DROP CONSTRAINT IF EXISTS chk_chatbot_value_writer;
ALTER TABLE chatbot_values ADD CONSTRAINT chk_chatbot_value_writer CHECK (
  written_by_kind = 'AGENT' OR (written_by_agent_id IS NULL AND written_by_worker_id IS NULL)
);

-- Only a value kept with a memory can be encrypted: the App's shared memory is never encrypted, and the key is that memory's.
ALTER TABLE chatbot_values DROP CONSTRAINT IF EXISTS chk_chatbot_value_encrypted;
ALTER TABLE chatbot_values ADD CONSTRAINT chk_chatbot_value_encrypted CHECK (NOT is_encrypted OR memory_id IS NOT NULL);

-- One value per name in one place (D-2026-12-13-001: the later write wins, by upsert on this key). A NULL column is part of
-- the place, so two NULLs are the same place (NULLS NOT DISTINCT, PostgreSQL 15+; Prisma cannot model it).
CREATE UNIQUE INDEX IF NOT EXISTS uq_chatbot_values_place
  ON chatbot_values (app_id, scope, task_id, channel_id, memory_id, user_id, key, item_key) NULLS NOT DISTINCT;

-- #1162: the writer's Worker is a typed Worker reference with no foreign key (provenance: the value is the App's and outlives
-- the Worker), so it sits under the same writer fence as every other one.
DROP TRIGGER IF EXISTS worker_reference_fence_1162 ON "chatbot_values";
CREATE TRIGGER worker_reference_fence_1162 AFTER INSERT OR UPDATE ON "chatbot_values"
  FOR EACH ROW EXECUTE FUNCTION worker_reference_fence_1162('w:$.written_by_worker_id');

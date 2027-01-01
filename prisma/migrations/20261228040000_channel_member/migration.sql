-- amalit-server#8885 (#6382 piece 2, slice C1): the Channel member row. A new, empty table and a new enum; nothing reads or writes
-- them yet (C3a, C3b and C4 build on them).
-- expand-safe: the previous image runs against this schema. It adds a table and an enum it never names, and changes no
-- existing column, constraint or trigger.
-- prod-preflight: required (the brief's), though nothing here can refuse on data: the table is created empty, so there is no
-- row for a CHECK or a unique to meet. The read-only counts (Channels, Workers, users) are in the pull request.

-- CreateEnum
CREATE TYPE "ChannelNotify" AS ENUM ('ALL', 'MENTIONS', 'NONE');

-- CreateTable
CREATE TABLE "channel_members" (
    "id" TEXT NOT NULL,
    "channel_id" TEXT NOT NULL,
    "user_id" TEXT,
    "worker_id" TEXT,
    "notify" "ChannelNotify" NOT NULL DEFAULT 'ALL',
    "can_post" BOOLEAN NOT NULL DEFAULT true,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "last_seen_seq" INTEGER NOT NULL DEFAULT 0,
    "channel_incarnation" INTEGER,
    "last_checked_at" TIMESTAMP(3),
    "last_responded_at" TIMESTAMP(3),
    "script_state" JSONB,
    "script_revision_id" TEXT,
    "added_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "removed_at" TIMESTAMP(3),
    "removed_by" TEXT,

    CONSTRAINT "channel_members_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "channel_members_user_id_idx" ON "channel_members"("user_id");

-- CreateIndex
CREATE INDEX "channel_members_worker_id_idx" ON "channel_members"("worker_id");

-- CreateIndex
CREATE UNIQUE INDEX "channel_members_channel_id_user_id_key" ON "channel_members"("channel_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "channel_members_channel_id_worker_id_key" ON "channel_members"("channel_id", "worker_id");

-- AddForeignKey
ALTER TABLE "channel_members" ADD CONSTRAINT "channel_members_channel_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "channels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "channel_members" ADD CONSTRAINT "channel_members_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "channel_members" ADD CONSTRAINT "channel_members_worker_id_fkey" FOREIGN KEY ("worker_id") REFERENCES "workers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- prisma/channel-member-invariants.sql, verbatim:
-- amalit-server#8885 (#6382 piece 2, slice C1): a participant's membership of a Channel. One source, shipped verbatim by
-- migration 20261228040000_channel_member (pinned by src/modules/platform/lib/channelMember8885.test.ts). Every statement
-- is idempotent. After worker-reference-invariants.sql, whose fence function the trigger uses.

-- A member is a person or a Worker: exactly one of the two. A scripted Worker's state lives on a Worker's row only.
ALTER TABLE channel_members DROP CONSTRAINT IF EXISTS chk_channel_member_participant;
ALTER TABLE channel_members ADD CONSTRAINT chk_channel_member_participant CHECK (num_nonnulls(user_id, worker_id) = 1);
ALTER TABLE channel_members DROP CONSTRAINT IF EXISTS chk_channel_member_script_state;
ALTER TABLE channel_members ADD CONSTRAINT chk_channel_member_script_state CHECK (script_state IS NULL OR worker_id IS NOT NULL);

-- #1162: the member's worker column is a typed Worker reference, so it sits under the same writer fence as every other one.
DROP TRIGGER IF EXISTS worker_reference_fence_1162 ON "channel_members";
CREATE TRIGGER worker_reference_fence_1162 AFTER INSERT OR UPDATE ON "channel_members"
  FOR EACH ROW EXECUTE FUNCTION worker_reference_fence_1162('w:$.worker_id');

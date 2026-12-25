-- #6560 (cor:aut:040, cor:sec:070:02): a person's staged request for a passkey-confirmed act. Additive: a new table the
-- previous image never reads, so it runs unchanged against this schema.
CREATE TABLE "act_confirmation_requests" (
    "id" TEXT NOT NULL,
    "act" TEXT NOT NULL,
    "requester_id" TEXT NOT NULL,
    "terms" JSONB NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'open',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT (clock_timestamp() AT TIME ZONE 'UTC'::text),
    "expires_at" TIMESTAMP(3) NOT NULL,
    "ended_at" TIMESTAMP(3),

    CONSTRAINT "act_confirmation_requests_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chk_act_confirmation_request_shape" CHECK (
      "act" IN ('API_KEY_MINT', 'ACCOUNT_DELETE', 'OWNER_GRANT')
      AND "state" IN ('open', 'completed')
      AND (("state" = 'open') = ("ended_at" IS NULL))
    )
);

CREATE INDEX "act_confirmation_requests_requester_state" ON "act_confirmation_requests"("requester_id", "state");

ALTER TABLE "act_confirmation_requests" ADD CONSTRAINT "act_confirmation_requests_requester_id_fkey"
  FOREIGN KEY ("requester_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

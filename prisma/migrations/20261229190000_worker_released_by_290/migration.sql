-- hadron-internal#290 (QAOS = no): who force-released a Worker name, so the releaser may not take it back.
-- contract: expand-safe, the previous image runs against this schema. A nullable column with no default and a foreign key that
-- clears it with the account (ON DELETE SET NULL); nothing is rewritten and the previous image never reads it.
-- prod-preflight: none
ALTER TABLE workers ADD COLUMN IF NOT EXISTS released_by_user_id TEXT;
DO $$ BEGIN
  ALTER TABLE workers ADD CONSTRAINT workers_released_by_user_id_fkey FOREIGN KEY (released_by_user_id) REFERENCES users(id) ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
CREATE INDEX IF NOT EXISTS workers_released_by_user_id_idx ON workers(released_by_user_id);

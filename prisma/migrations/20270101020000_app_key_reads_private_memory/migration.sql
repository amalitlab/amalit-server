-- amalit-server#9906 slice A (cor:dmo:060:20): the flavour of an App key that reads its owner's private memory.
-- Expand-safe: a new column with a default; an older server ignores it. Every key that exists is an ordinary key.
-- No key of this flavour can be made by any door yet (the creation door is slice C, a later release); an older server
-- does not recognise the `hdr_appr_` prefix such a key is shown as, so it refuses the key instead of serving it as one that can write.
ALTER TABLE "app_keys" ADD COLUMN "reads_private_memory" BOOLEAN NOT NULL DEFAULT false;

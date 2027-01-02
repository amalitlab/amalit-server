-- amalit-server#8936 (S11): the servers an account asked links to, kept encrypted in the pending deletion notice until it is sent.
-- A nullable column: safe for the previous server version (it never reads or writes it).
ALTER TABLE "user_deletion_notices" ADD COLUMN "linked_servers_ciphertext" TEXT;

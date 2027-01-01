-- #6899 (decision D-2026-12-05-005): the modules installed in this database, one row each. A server that lacks a recorded
-- module refuses to start (src/modules/auth/lib/installedModules.ts).
-- expand-safe: the previous image runs against this schema (a new table it never reads or writes)
CREATE TABLE "installed_modules" (
    "name" TEXT NOT NULL,
    "installed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "installed_modules_pkey" PRIMARY KEY ("name")
);

-- A database already in use holds the data of every module of today, so all of them are recorded here and not left to the
-- first server that starts: a server with fewer modules could otherwise start on it first. A user, deleted or not, is the
-- sign of use. An empty database records nothing; the first server to start records its own modules.
INSERT INTO "installed_modules" ("name")
SELECT m."name"
FROM (VALUES ('auth'), ('core'), ('specs'), ('platform'), ('proj'), ('team'), ('chatbot'), ('analytics'), ('fed'), ('billing'), ('gh')) AS m("name")
WHERE EXISTS (SELECT 1 FROM "users");

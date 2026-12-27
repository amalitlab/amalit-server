-- amalit-server#9061 (cor:aut:030:01): the closed sets of a provider sign-in's record.
ALTER TABLE "provider_sign_in_records" DROP CONSTRAINT IF EXISTS "chk_provider_sign_in_record";
ALTER TABLE "provider_sign_in_records" ADD CONSTRAINT "chk_provider_sign_in_record" CHECK (
  "provider" IN ('apple', 'google', 'github')
  AND "added_via" IN ('signup', 'provider_fresh_sign_in', 'emailed_link', 'merge', 'email_match', 'helped', 'unknown')
);

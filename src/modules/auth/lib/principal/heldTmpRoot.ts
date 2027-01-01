/**
 * A root name a principal ALREADY HOLDS keeps working when it starts with `tmp-` (#8959, urn-lib-js 0.2.0).
 *
 * hrn:node:hadronmemory.com:specs:cor:urn:010:01 (Decided, QAHQ a): no person or organization takes a root that starts with
 * `tmp-`. urn-lib-js 0.2.0 enforces it in `validateOrgSlug` and `validateUserHandle` (`reserved-word-slug`). The same rule
 * carries a Proposed half, built as it is today: someone who already holds such a name keeps it, may use it as a root, and
 * may rename out of the prefix but not within it. So a validator that judges a NEW claim must not judge a name the caller
 * already holds as one: that would refuse `userHandleRoot` for a promoted private memory, an `updateMyProfile` that leaves
 * the handle as it is, and an `updateOrganization` that changes only the display name.
 */
import { UrnParseError } from '../../../../shared/lib/urn.js';
import { TMP_ROOT_PREFIX, isTmpRoot } from './mintPrincipal.js';

/**
 * `validate(name)`, except that a `tmp-` name equal to `held` (the name the caller holds now, read under the row lock) is not
 * refused for its prefix. ONLY the prefix refusal is skipped: the name must still pass every other rule `validate` applies,
 * which is checked on the same name with the prefix's last letter changed (`tmq-…`: the same length, charset and tail).
 * A name that is not `held`, or does not start with `tmp-`, is judged by `validate` alone, so a new claim of `tmp-x` is
 * refused as the library refuses it (`BAD_USER_INPUT`, `reserved-word-slug`).
 */
export function validateKeepingHeldTmp(validate: (name: string) => void, name: string, held: string | null | undefined): void {
  try {
    validate(name);
  } catch (err) {
    // `name` is judged as given: both callers hand in a lower-cased name (a handle is normalized, an organization root must be
    // lower case), so a name that differs from the held one in letter case, `TMP-old.com` against `tmp-old.com`, is a new
    // claim, not the held name (and `tmq-` below keeps the case, so the other rules still see the real spelling).
    const heldHere = held != null && held.toLowerCase() === name;
    if (!(err instanceof UrnParseError) || err.reason !== 'reserved-word-slug' || !isTmpRoot(name) || !heldHere) throw err;
    validate(`tmq-${name.slice(TMP_ROOT_PREFIX.length)}`);
  }
}

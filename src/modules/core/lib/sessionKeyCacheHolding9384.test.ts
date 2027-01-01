/**
 * #9384 (a) (from #9257's seat finding AT0.19843.2.4 F10; cor:sec:040:02): a held key's class is fixed by its first
 * holder. A re-set that names another class is refused and leaves the entry as it was, so no caller can turn a `personal`
 * entry (served to its owner only) into a `private` one (served to every reader the access gate admits). A re-set of the
 * same class still re-records the owner, as before.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { parseDataKey } from '../../../shared/lib/crypto.js';
import { emptyActor, publishKeyOwner, requestActorStorage } from '../../../shared/lib/requestActor.js';
import { SessionKeyCache, SessionKeyHoldingClassError } from './sessionKeyCache.js';

const KEY = parseDataKey(Buffer.alloc(32, 7).toString('base64'));
const MEM = 'mem-9384';
const OWNER = 'user-owner-9384';
const OTHER = 'user-other-9384';

/** A lookup as `userId` acting as themselves in a request (what `publishRequestCaller` records), or as nobody. */
const lookupAs = (cache: SessionKeyCache, userId: string | null) =>
  requestActorStorage.run(emptyActor(), () => {
    publishKeyOwner(userId);
    return cache.getByMemoryId(MEM);
  });

let cache = new SessionKeyCache();
afterEach(() => { cache = new SessionKeyCache(); });

describe('#9384 (a): a re-set never changes a held key\'s class', () => {
  it('a personal entry re-set as private is refused, and the key is still served to its owner only', () => {
    cache.set('s-owner', MEM, KEY, { memoryClass: 'personal', ownerUserId: OWNER });
    expect(() => cache.set('s-other', MEM, KEY, { memoryClass: 'private' })).toThrow(SessionKeyHoldingClassError);
    expect(lookupAs(cache, OWNER)).not.toBeNull();
    expect(lookupAs(cache, OTHER)).toBeNull();
    expect(lookupAs(cache, null)).toBeNull();
  });

  it('a refused re-set does not make its session a holder', () => {
    cache.set('s-owner', MEM, KEY, { memoryClass: 'personal', ownerUserId: OWNER });
    expect(() => cache.set('s-other', MEM, KEY, { memoryClass: 'private' })).toThrow(SessionKeyHoldingClassError);
    // The owner's own release ends the entry: the refused session holds no reference that keeps it alive.
    cache.release('s-owner', MEM);
    expect(lookupAs(cache, OWNER)).toBeNull();
  });

  it('a private entry re-set as personal is refused too: the class is the first holder\'s', () => {
    cache.set('s-a', MEM, KEY, { memoryClass: 'private' });
    expect(() => cache.set('s-b', MEM, KEY, { memoryClass: 'personal', ownerUserId: OWNER })).toThrow(SessionKeyHoldingClassError);
    expect(lookupAs(cache, OTHER)).not.toBeNull();
  });

  it('control: a personal re-set of the same class re-records the owner, as before', () => {
    cache.set('s-a', MEM, KEY, { memoryClass: 'personal', ownerUserId: OWNER });
    cache.set('s-b', MEM, KEY, { memoryClass: 'personal', ownerUserId: OTHER });
    expect(lookupAs(cache, OTHER)).not.toBeNull();
    expect(lookupAs(cache, OWNER)).toBeNull();
  });
});

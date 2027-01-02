/**
 * amalit-server#9896: the read-only holder check lists who already holds a root under the `amalit.` prefix.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/shared/integrations/db/client.js';
import { cleanDb } from '../src/shared/test/helpers.js';
import { listAmalitRoots } from './check-amalit-roots9896.js';

beforeEach(async () => { await cleanDb(db); });

describe('#9896 the read-only holder check', () => {
  it('lists the principals, handles and organization roots under the prefix in any case, and prints no more than name, kind, id and status', async () => {
    await db.user.create({ data: { id: 'u-held', handle: 'Amalit.Old', roles: ['READER'], email: 'held@example.test' } });
    await db.principal.create({ data: { name: 'amalit.gone', kind: 'org', status: 'released' } });
    await db.organization.create({ data: { id: 'o-held', name: 'Old', urn: 'amalit.old.com' } });
    // A mixed-case root, as stored: the organization match is insensitive too (#10145).
    await db.organization.create({ data: { id: 'o-mixed', name: 'Mixed', urn: 'Amalit.Mixed.com' } });
    await db.principal.create({ data: { name: 'amalitlab', kind: 'org', status: 'active' } });
    const lines: string[] = [];
    expect(await listAmalitRoots(db, (l) => lines.push(l))).toBe(4);
    const text = lines.join('\n');
    expect(text).toContain('principal\tamalit.gone\torg\treleased');
    expect(text).toContain('user\tAmalit.Old\tu-held'); // matched in any letter case, printed as stored
    expect(text).toContain('organization\tamalit.old.com\to-held');
    expect(text).toContain('organization\tAmalit.Mixed.com\to-mixed'); // an organization's root matched in any letter case, printed as stored
    expect(text).not.toContain('amalitlab');
    expect(text).not.toContain('held@example.test');
    expect(text).not.toContain('@');
  });

  it('finds nothing on an empty stack', async () => {
    expect(await listAmalitRoots(db, () => {})).toBe(0);
  });
});

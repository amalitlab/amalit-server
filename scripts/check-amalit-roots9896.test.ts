/**
 * amalit-server#9896: the read-only holder check lists who already holds a root under the `amalit.` prefix (and, since #10052, with `.amalit.` inside it: its own test file).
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

describe('#10052 the read-only holder check lists a name with the word inside it', () => {
  it('lists a held name with the word inside it (any case, any status) and not a near miss, and prints no more than name, kind, id and status', async () => {
    await db.user.create({ data: { id: 'u-in', handle: 'plain-in', roles: ['READER'], email: 'inside@example.test' } });
    await db.principal.create({ data: { name: 'eu.amalit.ai', kind: 'org', status: 'active' } });
    await db.principal.create({ data: { name: 'gone.amalit.com', kind: 'org', status: 'released' } });
    await db.organization.create({ data: { id: 'o-in', name: 'Inside', urn: 'a.b.Amalit.eu' } });
    await db.principal.create({ data: { name: 'myamalit.com', kind: 'org', status: 'active' } });
    await db.principal.create({ data: { name: 'foo.amalit', kind: 'org', status: 'active' } });
    await db.principal.create({ data: { name: 'x.amalitlab.com', kind: 'org', status: 'active' } });
    const lines: string[] = [];
    expect(await listAmalitRoots(db, (l) => lines.push(l))).toBe(3);
    const text = lines.join('\n');
    expect(text).toContain('principal\teu.amalit.ai\torg\tactive');
    expect(text).toContain('principal\tgone.amalit.com\torg\treleased');
    expect(text).toContain('organization\ta.b.Amalit.eu\to-in');
    expect(text).not.toMatch(/myamalit|foo\.amalit\t|amalitlab/);
    expect(text).not.toContain('inside@example.test');
    expect(text).not.toContain('@');
  });

  it('finds the pattern in both halves at once, the prefix and the inside', async () => {
    await db.principal.create({ data: { name: 'amalit.com', kind: 'org', status: 'active' } });
    await db.principal.create({ data: { name: 'eu.amalit.ai', kind: 'org', status: 'active' } });
    expect(await listAmalitRoots(db, () => {})).toBe(2);
  });
});

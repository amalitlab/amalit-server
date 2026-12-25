/**
 * #809 (cor:api:010:02; Holger's ruling on question QJQ, 2026-12-15): a merge must not strand the source's dashboard on
 * the tombstone.
 * Tiles: the target keeps its layout and the source's tiles are deleted; a target with no tiles takes the source's
 * with their order. Presets: both survive; a source preset whose (type, name) the target uses becomes "Name (merged)",
 * then "Name (merged 2)", ..., the base sliced so the result stays within the 60-character name cap.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { Prisma } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { mergeUsers } from '../../test/mergeConsent.js';

beforeEach(async () => { await cleanDb(db); });

async function pair() {
  const source = await db.user.create({ data: { handle: 'dash-source' } });
  const target = await db.user.create({ data: { handle: 'dash-target' } });
  return { source, target };
}
const tile = (userId: string, position: number, config: object = { n: position }) =>
  db.dashboardWidget.create({ data: { userId, type: 'MEMORY_STATS', position, config } });
const preset = (userId: string, name: string, type: 'MEMORY_STATS' | 'USAGE_ACTIVITY' = 'USAGE_ACTIVITY', config: object = { by: userId }) =>
  db.dashboardWidgetPreset.create({ data: { userId, type, name, config } });
const presetsOf = async (userId: string) =>
  (await db.dashboardWidgetPreset.findMany({ where: { userId }, orderBy: [{ type: 'asc' }, { name: 'asc' }] }));
const noneOnSource = async (sourceId: string) => {
  expect(await db.dashboardWidget.count({ where: { userId: sourceId } })).toBe(0);
  expect(await db.dashboardWidgetPreset.count({ where: { userId: sourceId } })).toBe(0);
};

describe('#809 mergeUsers dashboard tiles', () => {
  it('keeps the target layout unchanged and deletes the source tiles', async () => {
    const { source, target } = await pair();
    const t = [await tile(target.id, 0), await tile(target.id, 1)];
    await tile(source.id, 0); await tile(source.id, 1); await tile(source.id, 2);
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });
    const after = await db.dashboardWidget.findMany({ where: { userId: target.id }, orderBy: { position: 'asc' } });
    expect(after.map(w => [w.id, w.position, w.config])).toEqual(t.map(w => [w.id, w.position, w.config]));
    expect(await db.dashboardWidget.count()).toBe(2);
    await noneOnSource(source.id);
  });

  it('moves the source tiles with their order when the target has none', async () => {
    const { source, target } = await pair();
    const s = [await tile(source.id, 0), await tile(source.id, 1), await tile(source.id, 2)];
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });
    const after = await db.dashboardWidget.findMany({ where: { userId: target.id }, orderBy: { position: 'asc' } });
    expect(after.map(w => [w.id, w.position])).toEqual(s.map(w => [w.id, w.position]));
    await noneOnSource(source.id);
  });
});

describe('#809 mergeUsers dashboard (more tiles)', () => {
  it('leaves a target-only layout alone when the source has no tiles', async () => {
    const { source, target } = await pair();
    const t = await tile(target.id, 0);
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });
    expect((await db.dashboardWidget.findMany()).map(w => w.id)).toEqual([t.id]);
  });
  it('bumps updated_at on a moved tile', async () => {
    const { source, target } = await pair();
    const s = await tile(source.id, 0);
    await db.$executeRaw`UPDATE dashboard_widgets SET updated_at = '2000-01-01' WHERE id = ${s.id}`;
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });
    expect((await db.dashboardWidget.findUniqueOrThrow({ where: { id: s.id } })).updatedAt.getFullYear()).toBeGreaterThan(2000);
  });
});

describe('#809 mergeUsers dashboard presets', () => {
  it('moves a source preset the target does not have, unchanged', async () => {
    const { source, target } = await pair();
    const b = await preset(source.id, 'B');
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });
    const after = await presetsOf(target.id);
    expect(after.map(p => [p.id, p.name, p.config])).toEqual([[b.id, 'B', b.config]]);
    await noneOnSource(source.id);
  });

  it('keeps the target preset and renames a clashing source preset "A (merged)" with its own config', async () => {
    const { source, target } = await pair();
    const tp = await preset(target.id, 'A');
    const sp = await preset(source.id, 'A');
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });
    const after = await presetsOf(target.id);
    expect(after.map(p => [p.id, p.name, p.config])).toEqual([[tp.id, 'A', tp.config], [sp.id, 'A (merged)', sp.config]]);
    await noneOnSource(source.id);
  });

  it('does not rename a same-named preset of a different type', async () => {
    const { source, target } = await pair();
    await preset(target.id, 'A', 'MEMORY_STATS');
    await preset(source.id, 'A', 'USAGE_ACTIVITY');
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });
    expect((await presetsOf(target.id)).map(p => [p.type, p.name])).toEqual([['MEMORY_STATS', 'A'], ['USAGE_ACTIVITY', 'A']]);
  });

  it('keeps a renamed 60-character name within 60 characters, ending in "(merged)"', async () => {
    const { source, target } = await pair();
    const long = 'x'.repeat(60);
    await preset(target.id, long);
    await preset(source.id, long);
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });
    const names = (await presetsOf(target.id)).map(p => p.name);
    expect(names).toHaveLength(2);
    const renamed = names.find(n => n !== long)!;
    expect(renamed.length).toBeLessThanOrEqual(60);
    expect(renamed.endsWith(' (merged)')).toBe(true);
  });

  it('trims trailing spaces off the sliced base', async () => {
    const { source, target } = await pair();
    const name = `${'x'.repeat(50)}${' '.repeat(5)}yyyyy`; // slicing to 51 chars would end in a space
    await preset(target.id, name);
    await preset(source.id, name);
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });
    const renamed = (await presetsOf(target.id)).map(p => p.name).find(n => n !== name)!;
    expect(renamed).toBe(`${'x'.repeat(50)} (merged)`); // the 51-char slice ends in a space, trimmed off
    expect(renamed.length).toBeLessThanOrEqual(60);
  });

  it('never splits a surrogate pair when slicing the base', async () => {
    const { source, target } = await pair();
    const name = `${'x'.repeat(50)}\u{1F600}${'y'.repeat(8)}`; // 60 units; the emoji straddles the cut at 51
    await preset(target.id, name);
    await preset(source.id, name);
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });
    const renamed = (await presetsOf(target.id)).map(p => p.name).find(n => n !== name)!;
    expect(renamed).toBe(`${'x'.repeat(50)} (merged)`);
    expect(renamed).not.toMatch(/[\uD800-\uDFFF]/); // no lone surrogate survives
  });

  it('Prisma refuses a lone surrogate on a raw statement and on an ORM write (why the cut must not split a pair)', async () => {
    // #6799, #8111: the comment on collisionFreePresetName states this; the probe keeps it true.
    const { target } = await pair();
    const p = await preset(target.id, 'A');
    const half = 'ab\uD83D (merged)';
    await expect(db.$executeRaw`UPDATE dashboard_widget_presets SET name = ${half} WHERE id = ${p.id}`)
      .rejects.toBeInstanceOf(Prisma.PrismaClientValidationError);
    await expect(db.dashboardWidgetPreset.update({ where: { id: p.id }, data: { name: half } }))
      .rejects.toMatchObject({ code: 'InvalidArg' });
    expect((await db.dashboardWidgetPreset.findUniqueOrThrow({ where: { id: p.id } })).name).toBe('A');
  });

  it('keeps a long name within 60 characters on a second clash', async () => {
    const { source, target } = await pair();
    const long = 'x'.repeat(60);
    await preset(target.id, long);
    await preset(target.id, `${'x'.repeat(51)} (merged)`);
    await preset(source.id, long);
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });
    const names = (await presetsOf(target.id)).map(p => p.name);
    expect(names).toContain(`${'x'.repeat(49)} (merged 2)`);
    expect(Math.max(...names.map(n => n.length))).toBeLessThanOrEqual(60);
  });

  it('renames per widget type independently across several types', async () => {
    const { source, target } = await pair();
    for (const type of ['MEMORY_STATS', 'USAGE_ACTIVITY'] as const) {
      await preset(target.id, 'A', type);
      await preset(source.id, 'A', type);
    }
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });
    expect((await presetsOf(target.id)).map(p => [p.type, p.name])).toEqual([
      ['MEMORY_STATS', 'A'], ['MEMORY_STATS', 'A (merged)'], ['USAGE_ACTIVITY', 'A'], ['USAGE_ACTIVITY', 'A (merged)'],
    ]);
  });

  it('names a second clash "A (merged 2)" and drops nothing', async () => {
    const { source, target } = await pair();
    await preset(target.id, 'A');
    await preset(target.id, 'A (merged)');
    await preset(source.id, 'A');
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });
    expect((await presetsOf(target.id)).map(p => p.name)).toEqual(['A', 'A (merged)', 'A (merged 2)']);
    await noneOnSource(source.id);
  });

  it('does not collide two source presets renamed in one merge', async () => {
    const { source, target } = await pair();
    await preset(target.id, 'A');
    await preset(target.id, 'A (merged)');
    await preset(source.id, 'A');
    await preset(source.id, 'A (merged)');
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });
    const names = (await presetsOf(target.id)).map(p => p.name);
    expect(names).toHaveLength(4);
    expect(new Set(names).size).toBe(4);
    expect(names).toContain('A (merged 2)');
    expect(names).toContain('A (merged) (merged)');
    await noneOnSource(source.id);
  });
});

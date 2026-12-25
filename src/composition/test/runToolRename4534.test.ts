/**
 * #4534 step 4, pull request 2 (AT0.16523): no run tool keeps a `hadron_*` name, and the former-name table is closed.
 *
 * Carried from pull request 1 (#7715, BLIND F2 on AT0.16522.2): the rename script kept run-tool names by a hand-made list,
 * so a missed name would have been left behind silently. That list is gone; these tests are what fails instead.
 */
import { describe, it, expect, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RUN_TOOL_NAMES, resolveRunTools } from '../lib/runner/tools/index.js';
import { currentRunToolName, FORMER_RUN_TOOL_NAMES } from '../../modules/platform/lib/runner/runToolNames.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const root = fileURLToPath(new URL('../../../', import.meta.url));

describe('#4534 the run tools are amalit_*', () => {
  it('no registered run tool has a hadron_* name', () => {
    expect(RUN_TOOL_NAMES.length).toBeGreaterThan(20);
    expect(RUN_TOOL_NAMES.filter((name) => /^hadron_/i.test(name))).toEqual([]);
  });

  it('every former name translates to a registered run tool, and every registered amalit_* run tool has its former name', () => {
    const registered = new Set(RUN_TOOL_NAMES);
    for (const former of FORMER_RUN_TOOL_NAMES) expect(registered.has(currentRunToolName(former)), former).toBe(true);
    const formerOf = new Set(FORMER_RUN_TOOL_NAMES.map((f) => currentRunToolName(f)));
    // Every run tool named amalit_* was a hadron_* tool before the rename; a tool added later would be the exception,
    // and it must then be named here on purpose.
    expect(RUN_TOOL_NAMES.filter((n) => n.startsWith('amalit_') && !formerOf.has(n))).toEqual([]);
  });

  it('the registry resolves a current name and leaves a former one to the loader', () => {
    expect(resolveRunTools(['amalit_create_node']).unknown).toEqual([]);
    // The loader translates (appRunDeps.ts); the registry itself knows only current names, so nothing else can.
    expect(resolveRunTools(['hadron_create_node']).unknown).toEqual(['hadron_create_node']);
  });

  it('no production source names a former run-tool name outside the table', () => {
    const pattern = new RegExp(`(?<![A-Za-z0-9_])(?:${FORMER_RUN_TOOL_NAMES.join('|')})(?![A-Za-z0-9_])`);
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name === 'generated' || e.name === 'node_modules') continue;
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (p.endsWith('.ts') && !p.endsWith('.test.ts') && !p.endsWith('runToolNames.ts')) {
          readFileSync(p, 'utf8').split('\n').forEach((line, i) => {
            if (pattern.test(line)) hits.push(`${p.slice(root.length)}:${i + 1}`);
          });
        }
      }
    };
    walk(join(root, 'src'));
    // The version log says what a version shipped, under the names it had then; so do its notes (#8581, .md, outside this .ts walk).
    expect(hits.filter((h) => !h.startsWith('src/composition/mcp/deploymentInfo.ts:') && !h.startsWith('src/composition/mcp/version-notes/'))).toEqual([]);
  });

  it('the rename script has no run-tool context left to keep a former name in', () => {
    const script = readFileSync(join(root, 'scripts/rename/rename-mcp-tools.mjs'), 'utf8');
    for (const gone of ['SHARED_WITH_RUN_TOOLS', 'RUN_TOOL_FILES', 'RUN_TOOL_LINE']) expect(script).not.toContain(gone);
  });
});

describe('#4534 effectiveActionPolicy reads a renamed run tool as the run\'s gate does', () => {
  it('DENY wins under both names; an allow on either name allows both', async () => {
    await cleanDb(db);
    const org = await db.organization.create({ data: { id: generateId(), name: 'rn-org', urn: 'rn-org' } });
    const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'rn-app', urn: 'rn-org::rn-app' } });
    const admin = await db.user.create({ data: { githubId: 94534, githubUsername: 'rn-admin', roles: ['READER'] } });
    await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
    const ctx = { db, roles: ['READER'], userId: admin.id } as Context;
    const explain = (action: string) => resolvers.Query.effectiveActionPolicy({}, { appRef: app.id, action }, ctx);

    await db.organization.update({ where: { id: org.id }, data: { policy: { allow: ['tool.hadron_send_email'] } } });
    await db.app.update({ where: { id: app.id }, data: { policy: { allow: ['run.execute'] } } });
    for (const action of ['tool.hadron_send_email', 'tool.amalit_send_email']) {
      const verdict = await explain(action);
      expect(verdict.allowed, action).toBe(false);
      expect(verdict.layers.map((l: { layer: string; allowed: boolean }) => [l.layer, l.allowed])).toEqual([['org', true], ['app', false]]);
    }

    await db.app.update({ where: { id: app.id }, data: { policy: { allow: ['tool.amalit_send_email'] } } });
    for (const action of ['tool.hadron_send_email', 'tool.amalit_send_email']) expect((await explain(action)).allowed, action).toBe(true);
  });
});

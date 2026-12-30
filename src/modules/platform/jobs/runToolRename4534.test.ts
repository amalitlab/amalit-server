/**
 * #4534 step 4, pull request 2 (AT0.16523): the run tools are `amalit_*`, and content stored under a former `hadron_*`
 * name keeps working. A stored allow on either name decides both names, a deny wins, and a call counts once.
 *
 * Policies are allow-only with default deny (hrn:node:hadronmemory.com:specs:cor:acl:040:01): a "deny" is a present link
 * that lists neither name. The deny cases come first in each block. The script node (cor:agt:010:04) is the run path:
 * it names its tool in stored content, has no model, and is admitted by the same gate as a model's call.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { evaluatePolicyChain, explainPolicyChain, type PolicyAction, type PolicyLink } from '@hadron-memory/access-control';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb, createDbRunConsentPrincipal } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { serveAgentBootPrompt } from '../test/servedBootPrompt.js';
import { NoAiConfigAvailableError } from '../lib/aiConfig.js';
import {
  currentRunToolName,
  explainRunToolPolicy,
  FORMER_RUN_TOOL_NAMES,
  runToolPolicyActions,
  runToolPolicyAllows,
} from '../lib/runner/runToolNames.js';

vi.mock('../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
vi.mock('../lib/resendToolClient.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/resendToolClient.js')>();
  return { ...actual, sendResendEmail: vi.fn(async () => ({ id: 'email_4534' })), isResendToolConfigured: vi.fn(() => true) };
});

import { sendResendEmail } from '../lib/resendToolClient.js';
import { encryptResendApiKey } from '../lib/resendSenders.js';
import { mintAppRun, executeAppRun, type RunExecutionDeps } from './appRuns.js';
import { makeProdRunDeps } from './appRunDeps.js';
import { activeMemoryWriteGrant } from '../test/appGrants5404.js';

const FORMER = 'hadron_create_node';
const CURRENT = 'amalit_create_node';
const link = (...allow: string[]): PolicyLink => ({ allow });
const BASE = ['run.execute', 'llm.invoke', 'memory.read', 'memory.write'];

describe('#4534 the policy reading: either name allows both, a link that lists neither denies both', () => {
  const action = `tool.${CURRENT}` as const;
  const formerAction = `tool.${FORMER}` as const;

  it('DENY: a present link that lists neither name denies the call under both names', () => {
    for (const called of [action, formerAction]) {
      expect(runToolPolicyAllows(called, [link(...BASE)])).toBe(false);
      expect(runToolPolicyAllows(called, [link(...BASE, 'tool.hadron_create_nodes', 'tool.amalit_create')])).toBe(false);
    }
  });

  it('DENY wins: one link lists a name, another present link lists neither, so the call is denied under both names', () => {
    for (const listed of [formerAction, action]) {
      for (const called of [action, formerAction]) {
        expect(runToolPolicyAllows(called, [link(listed), link(...BASE)]), `${listed} then none, called ${called}`).toBe(false);
        expect(runToolPolicyAllows(called, [link(...BASE), link(listed)]), `none then ${listed}, called ${called}`).toBe(false);
        expect(runToolPolicyAllows(called, [link(listed), null, link(...BASE)])).toBe(false);
      }
    }
  });

  it('ALLOW: a link that lists either name, or both, allows the call under both names', () => {
    for (const stored of [[formerAction], [action], [formerAction, action]]) {
      for (const called of [action, formerAction]) {
        expect(runToolPolicyAllows(called, [link(...stored)]), `stored ${stored.join('+')}, called ${called}`).toBe(true);
      }
    }
  });

  it('ALLOW across links: each present link may list a different name', () => {
    for (const called of [action, formerAction]) {
      expect(runToolPolicyAllows(called, [link(formerAction), link(action), null])).toBe(true);
    }
  });

  it('wildcards keep their meaning, and absent links restrict nothing', () => {
    for (const called of [action, formerAction]) {
      expect(runToolPolicyAllows(called, [link('tool.*')])).toBe(true);
      expect(runToolPolicyAllows(called, [link('*')])).toBe(true);
      expect(runToolPolicyAllows(called, [null, undefined])).toBe(true);
      expect(runToolPolicyAllows(called, [link('memory.*')])).toBe(false);
    }
  });

  it('only the closed table is translated: other actions read exactly as evaluatePolicyChain reads them', () => {
    const others: PolicyAction[] = ['tool.web_fetch', 'tool.hadron_teleport', 'tool.amalit_teleport', 'memory.write', 'tool.web_poll'];
    const chains: PolicyLink[][] = [[link('tool.hadron_teleport')], [link('tool.web_fetch')], [link('tool.*')], [link(...BASE)]];
    for (const a of others) {
      expect(runToolPolicyActions(a)).toEqual([a]);
      for (const chain of chains) expect(runToolPolicyAllows(a, chain)).toBe(evaluatePolicyChain(a, chain));
    }
    expect(runToolPolicyAllows('tool.amalit_teleport', [link('tool.hadron_teleport')])).toBe(false);
  });

  it('every former name maps to its amalit_* name, and back for the policy', () => {
    expect(FORMER_RUN_TOOL_NAMES.length).toBeGreaterThan(0);
    for (const former of FORMER_RUN_TOOL_NAMES) {
      const current = `amalit_${former.slice('hadron_'.length)}`;
      expect(currentRunToolName(former)).toBe(current);
      expect(currentRunToolName(current)).toBe(current);
      expect(runToolPolicyActions(`tool.${former}`)).toEqual([`tool.${current}`, `tool.${former}`]);
      expect(runToolPolicyActions(`tool.${current}`)).toEqual([`tool.${current}`, `tool.${former}`]);
    }
    expect(currentRunToolName('web_fetch')).toBe('web_fetch');
  });

  it('effectiveActionPolicy explains with the same reading, per layer', () => {
    const layers = [
      { layer: 'org', link: link(formerAction) },
      { layer: 'user', link: null },
      { layer: 'app', link: link(...BASE) },
    ];
    for (const called of [action, formerAction]) {
      const explained = explainRunToolPolicy(called, layers);
      expect(explained.allowed).toBe(false);
      expect(explained.layers.map((l) => [l.layer, l.present, l.allowed])).toEqual([['org', true, true], ['user', false, true], ['app', true, false]]);
      expect(explainRunToolPolicy(called, [layers[0]!, layers[1]!]).allowed).toBe(true);
    }
    // An action outside the table explains exactly as the package does.
    expect(explainRunToolPolicy('tool.web_fetch', layers)).toEqual(explainPolicyChain('tool.web_fetch', layers));
  });
});

// ── The run path: a script node names the tool in stored content ─────────────────────────────────────────────────────

const ORG_URN = 'rename4534-org';
const ENTRY = `${ORG_URN}::flowmem::flow:s`;
const TARGET = `${ORG_URN}::flowmem::tasks:from-script`;
let orgId: string;
let appId: string;
let memoryId: string;
let agentId: string;

const makeNode = async (loc: string, extra: Record<string, unknown> = {}) =>
  (await db.node.create({ data: { id: generateId(), memoryId, loc, name: loc.split(':').pop()!, tags: [], ...extra } as never })).id;
const script = (tool: string, args: Record<string, unknown> = { urn: TARGET, name: 'From script', content: 'made', nodeType: 'info' }) => ({
  data: { script: { call: { tool, args } } } as never,
});

beforeEach(async () => {
  vi.clearAllMocks();
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: ORG_URN, urn: ORG_URN } })).id;
  appId = (await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'rename-app', urn: `${ORG_URN}::rename-app` } })).id;
  memoryId = (await db.memory.create({
    data: { id: generateId(), organizationId: orgId, name: 'flowmem', urn: `${ORG_URN}:flowmem`, class: 'knowledge', visibility: 'PUBLIC' },
  })).id;
  agentId = (await db.agent.create({ data: { id: generateId(), organizationId: orgId, name: 'rename-agent', urn: `${ORG_URN}:rename-agent` } })).id;
  await db.appAgent.create({ data: { appId, agentId } });
  await serveAgentBootPrompt(db, agentId, 'Test boot prompt.');
  await db.agentMemoryItem.create({ data: { agentId, memoryId, role: 'read-write' } });
  const grantor = await createDbRunConsentPrincipal(db, orgId, appId);
  await db.orgMember.update({ where: { organizationId_userId: { organizationId: orgId, userId: grantor.userId } }, data: { role: 'ADMIN' } });
  for (const prefix of ['tasks', 'runs']) await activeMemoryWriteGrant(appId, memoryId, { issuerUserId: grantor.userId, prefix });
});

function deps(opts: { noConfig?: boolean } = { noConfig: true }) {
  const llm = vi.fn(async () => ({ text: 'x', tokensIn: 5, tokensOut: 5, provider: 'anthropic', model: 'test' }));
  const llmTools = vi.fn(async () => ({ text: 'done', tokensIn: 1, tokensOut: 1, provider: 'anthropic', model: 'test', toolCalls: [] }));
  const resolveConfig = vi.fn(async () => {
    if (opts.noConfig) throw new NoAiConfigAvailableError('default', 'this run');
    return { config: { provider: 'anthropic', model: 'test' } } as never;
  });
  const d: RunExecutionDeps = { ...makeProdRunDeps(db), resolveConfig, llm, llmObject: vi.fn(), llmTools, onTerminal: undefined };
  return { d, llmTools };
}

const mint = async (eventData: Record<string, unknown> = {}) =>
  mintAppRun(db, {
    owner: { organizationId: orgId }, appId, agentId, triggerKind: 'MANUAL', entryNodeUrn: ENTRY, eventData,
    consentPrincipal: await createDbRunConsentPrincipal(db, orgId, appId),
  });
const failureOf = async (id: string) => (await db.appRun.findUniqueOrThrow({ where: { id } })).failure as { code?: string };
const targetNode = () => db.node.findUnique({ where: { loc_memoryId: { loc: 'tasks:from-script', memoryId } } });
const setPolicy = async (layer: 'org' | 'app', allow: string[]) =>
  layer === 'org'
    ? db.organization.update({ where: { id: orgId }, data: { policy: { allow } } })
    : db.app.update({ where: { id: appId }, data: { policy: { allow } } });

describe('#4534 a stored script node under either name, against stored policies under either name', () => {
  it('DENY: the App policy lists neither name: refused under both called names, nothing written', async () => {
    for (const called of [FORMER, CURRENT]) {
      await db.node.deleteMany({ where: { memoryId } });
      await makeNode('flow:s', script(called));
      await setPolicy('app', BASE);
      const run = await mint();
      expect(await executeAppRun(db, run.id, deps().d), called).toBe('failed');
      expect((await failureOf(run.id)).code).toBe('ACTIVATION_DENIED');
      expect(await targetNode()).toBeNull();
    }
  });

  it('DENY wins: the org allows one name, the App lists neither: refused under both called names', async () => {
    for (const listed of [FORMER, CURRENT]) {
      for (const called of [FORMER, CURRENT]) {
        await db.node.deleteMany({ where: { memoryId } });
        await makeNode('flow:s', script(called));
        await setPolicy('org', [...BASE, `tool.${listed}`]);
        await setPolicy('app', BASE);
        const run = await mint();
        expect(await executeAppRun(db, run.id, deps().d), `org lists ${listed}, called ${called}`).toBe('failed');
        expect((await failureOf(run.id)).code).toBe('ACTIVATION_DENIED');
        expect(await targetNode()).toBeNull();
      }
    }
  });

  it('ALLOW: a policy that lists either name admits the call under both, counted once and recorded under the current name', async () => {
    for (const listed of [FORMER, CURRENT]) {
      for (const called of [FORMER, CURRENT]) {
        await db.node.deleteMany({ where: { memoryId } });
        await makeNode('flow:s', script(called));
        await setPolicy('org', [...BASE, `tool.${listed}`]);
        await setPolicy('app', [...BASE, `tool.${listed === FORMER ? CURRENT : FORMER}`]);
        const run = await mint();
        expect(await executeAppRun(db, run.id, deps().d), `listed ${listed}, called ${called}`).toBe('completed');
        expect((await targetNode())?.name).toBe('From script');
        const after = await db.appRun.findUniqueOrThrow({ where: { id: run.id } });
        // One action for the call and one for the output write: the call is not charged twice under two names.
        expect((run.budgetActions ?? 0) - (after.budgetActions ?? 0)).toBe(2);
        expect(after.actionsSpent).toBe(2);
        expect((after.hops as Array<Record<string, unknown>>)[0]).toMatchObject({ toolCalls: [{ name: CURRENT, ok: true }] });
      }
    }
  });

  it('a former name outside the table stays unknown and is refused at load under the name it was declared with', async () => {
    await makeNode('flow:s', script('hadron_teleport'));
    const run = await mint();
    expect(await executeAppRun(db, run.id, deps().d)).toBe('failed');
    expect((await failureOf(run.id)) as { code?: string; message?: string }).toMatchObject({ code: 'NODE_LOAD_FAILED', message: expect.stringContaining('hadron_teleport') });
  });

  describe('#8160 F4: the grant tools exist only while signing is on, and the error names what the author wrote', () => {
    const GRANT = 'hadron_create_grant'; // rename:keep
    const GRANT_NOW = 'amalit_create_grant';
    afterEach(() => vi.unstubAllEnvs());
    const messageOf = async (id: string) => ((await failureOf(id)) as { code?: string; message?: string });

    it('signing off, a tools node declaring the former name: the error names it, then the current name', async () => {
      vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'false');
      await makeNode('flow:s', { content: 'Ask.', data: { tools: [GRANT] } as never });
      const run = await mint();
      const { d, llmTools } = deps({ noConfig: false });
      expect(await executeAppRun(db, run.id, d)).toBe('failed');
      expect(await messageOf(run.id)).toMatchObject({ code: 'NODE_LOAD_FAILED', message: expect.stringMatching(new RegExp(`^Unknown tool\\(s\\) on ".*": ${GRANT} \\(${GRANT_NOW}\\)\\.$`)) });
      expect(llmTools).not.toHaveBeenCalled();
    });

    it('signing off, a tools node declaring the current name: the error names the current name once, as written', async () => {
      vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'false');
      await makeNode('flow:s', { content: 'Ask.', data: { tools: [GRANT_NOW] } as never });
      const run = await mint();
      expect(await executeAppRun(db, run.id, deps({ noConfig: false }).d)).toBe('failed');
      expect((await messageOf(run.id)).message).toMatch(new RegExp(`": ${GRANT_NOW}\\.$`));
    });

    it('signing off, a script node declaring the former name: the same error', async () => {
      vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'false');
      await makeNode('flow:s', script(GRANT));
      const run = await mint();
      expect(await executeAppRun(db, run.id, deps().d)).toBe('failed');
      expect((await messageOf(run.id)).message).toMatch(new RegExp(`": ${GRANT} \\(${GRANT_NOW}\\)\\.$`));
    });

    it('signing on, either name loads the one current tool', async () => {
      vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
      for (const declared of [[GRANT], [GRANT_NOW], [GRANT, GRANT_NOW]]) {
        await db.node.deleteMany({ where: { memoryId } });
        await makeNode('flow:s', { content: 'Ask.', data: { tools: declared } as never });
        const run = await mint();
        const { d, llmTools } = deps({ noConfig: false });
        await executeAppRun(db, run.id, d);
        expect(llmTools, declared.join('+')).toHaveBeenCalledTimes(1);
        expect((llmTools.mock.calls[0] as unknown[])[3]).toEqual([GRANT_NOW]);
      }
    });
  });

  it('a tools node that declares a former name, or both names, gets the current tool once', async () => {
    for (const declared of [[FORMER], [FORMER, CURRENT], [CURRENT, FORMER]]) {
      await db.node.deleteMany({ where: { memoryId } });
      await makeNode('flow:s', { content: 'Make it.', data: { tools: declared } as never });
      const run = await mint();
      const { d, llmTools } = deps({ noConfig: false });
      await executeAppRun(db, run.id, d);
      expect(llmTools, declared.join('+')).toHaveBeenCalledTimes(1);
      expect((llmTools.mock.calls[0] as unknown[])[3]).toEqual([CURRENT]);
    }
  });

  describe('a send under its former name: one quota unit and one ticket', () => {
    beforeEach(async () => {
      await db.resendSender.create({
        data: { id: generateId(), organizationId: orgId, fromAddress: 'Acme <agent@acme.example>', apiKeyEncrypted: encryptResendApiKey('re_test_secret') },
      });
    });
    const quotaUsed = async (scopeKind: 'app' | 'org') =>
      (await db.quotaCounter.findFirst({ where: { scopeKind, scopeId: scopeKind === 'app' ? appId : orgId, action: 'email.send', window: 'day' } }))?.used ?? 0;

    it('DENY: an App policy that lists neither email name refuses the former name before any quota or ticket', async () => {
      await makeNode('flow:s', script('hadron_send_email', { to: 'person@example.net', subject: 'Alert', text: 'x' }));
      await setPolicy('app', [...BASE, 'comm.outbound']);
      const ticket = await db.actionTicket.create({ data: { id: generateId(), organizationId: orgId, appId: null, action: 'comm.outbound', mintedBy: 'test' } });
      const run = await mint();
      expect(await executeAppRun(db, run.id, deps().d)).toBe('failed');
      expect((await failureOf(run.id)).code).toBe('ACTIVATION_DENIED');
      expect(sendResendEmail).not.toHaveBeenCalled();
      expect([await quotaUsed('app'), await quotaUsed('org')]).toEqual([0, 0]);
      expect((await db.actionTicket.findUniqueOrThrow({ where: { id: ticket.id } })).consumedAt).toBeNull();
    });

    it('a policy that lists the former name admits it: sent once, email.send counted once per scope, one ticket of two used', async () => {
      await makeNode('flow:s', script('hadron_send_email', { to: 'person@example.net', subject: 'Alert', text: 'x' }));
      await setPolicy('app', [...BASE, 'comm.outbound', 'tool.hadron_send_email']);
      const tickets = await Promise.all([1, 2].map(() =>
        db.actionTicket.create({ data: { id: generateId(), organizationId: orgId, appId: null, action: 'comm.outbound', mintedBy: 'test' } })));
      const run = await mint();
      expect(await executeAppRun(db, run.id, deps().d)).toBe('completed');
      expect(sendResendEmail).toHaveBeenCalledTimes(1);
      expect([await quotaUsed('app'), await quotaUsed('org')]).toEqual([1, 1]);
      const used = await db.actionTicket.count({ where: { id: { in: tickets.map((t) => t.id) }, consumedByRunId: run.id } });
      expect(used).toBe(1);
      const hops = (await db.appRun.findUniqueOrThrow({ where: { id: run.id } })).hops as Array<Record<string, unknown>>;
      expect(hops[0]).toMatchObject({ toolCalls: [{ name: 'amalit_send_email', ok: true }] });
    });
  });
});

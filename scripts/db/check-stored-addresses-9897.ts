/**
 * #9897, slice C (rule cor:urn:030:01; Holger's decision 10 on #9654): the check to run on one server after its rename. It lists every stored
 * address, in the fields below, that does not open, and counts the automation pins that no longer match, and the v3 pins, whose shape is frozen,
 * so their owners can be told before the rename.
 *
 *   DATABASE_URL=<url> pnpm tsx scripts/db/check-stored-addresses-9897.ts
 *
 * READ-ONLY: findMany and findFirst reads, and the pin captures a run makes before it starts; no write, no flag that writes. No argument.
 *
 * NO production run, not even this one, is granted by this file: running it, or the v3 count it prints, against a production server
 * needs its own authorizations-register row (CLAUDE.md, "Production database"). Run it TWICE on a server: BEFORE the rename, for the v3 pins
 * (their owners are told from that list) and for the pins already stale, and AFTER it, for the addresses that do not open and the pins the rename
 * broke; a pin already stale from an edit of its pages looks the same as one the rename broke, so the before-run is the baseline to compare with.
 * Its output carries addresses (names of organizations and memories) and ids: read it where the server's own logs are read, not in a public place.
 *
 * What is read:
 *  - ADDRESSES, each by the lookup `includeUrnTarget` uses (the live address first, then the alias map, an ambiguous address naming nothing):
 *      app_runs.entry_node_urn and .cur_node_urn, of runs that are PENDING or RUNNING (a finished run keeps the address it had);
 *      agent_schedules.entry_node_urn and agent_webhooks.entry_node_urn (live rows, enabled or not), web_fetch_poll_bindings.entry_node_urn
 *      (not cancelled), trigger_detachments.entry_node_urn;
 *      agents, app_agents, app_agent_customizations and workers: boot_prompt_urn.
 *    An address "opens" when it leads to a live node of a live memory. That is identity only: an alias gives no access, so this does not say that
 *    the run's principal can read it. Each line also says whether the row's own node id (entry_node_id, boot_prompt_node_id) still finds a live node
 *    (by_id=live|gone), or the row has none (none) or the field has no such id (n/a): a row with a live id keeps working by id and is the lesser finding.
 *    Tables are read by keyset, a page at a time (an id greater than the last one seen), so a row that changes between pages cannot end the scan early.
 *  - PINS, on the live schedules and webhooks: each stored pin is parsed and captured again as a run captures it before it starts (the trigger's own
 *    App, user and organization, the pin's own format); a pin whose hash differs, or whose graph is no longer available or readable, "no longer
 *    matches". A trigger with no pin, an unadopted marker or a pin that does not parse counts as unadopted (as the approvals list reads it); a pin
 *    whose own hash does not match its content counts as unreadable. A pin that cannot be captured for any OTHER reason (an error of the
 *    database or of the code, not a missing or unreadable graph) is listed as pin_check_error and counted in check_errors, and the scan goes on.
 *
 * Exit codes: 0 every stored address opens and no pin fails to match (v3 pins are counted, they do not change the exit code);
 * 1 addresses or pins found, a pin that could not be checked, or the check failed; 2 usage.
 */
// The composition fills what `core` asks of the modules above it; a stand-alone process that reads through the shared code loads it first.
import '../../src/composition/hooks.js';
import { pathToFileURL } from 'node:url';
import { PrismaClient } from '../../src/generated/prisma/index.js';
import { includeUrnTarget } from '../../src/modules/core/lib/includes/includeUrnTarget.js';
import { AutomationPinError, captureAutomationPin, parseAutomationPin } from '../../src/modules/platform/lib/automation/pins.js';
import { configSelection } from '../../src/modules/platform/lib/automation/identities.js';
import { runAuthContext } from '../../src/modules/auth/lib/auth/runPrincipal.js';
import { NodeNotFoundError } from '../../src/shared/lib/entityRef/errors.js';

const TAG = 'db.stored_addresses_check';
const PAGE = 500;

export interface StoredAddressesIo {
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
}

interface Stored { table: string; id: string; field: string; address: string; nodeId?: string | null }

export interface StoredAddressesReport {
  unopened: number;
  pins: { triggers: number; v3: number; v4: number; unadopted: number; unreadable: number; noLongerMatch: number };
  /** Pins that could not be captured for a reason that is neither a missing graph nor an unreadable one. */
  checkErrors: number;
}

export interface CheckOptions {
  /** Rows read per page; a test sets it small to cross page boundaries. */
  pageSize?: number;
}

/** Rows of one model, a page at a time by keyset: `read` is given the last key seen, and asks for keys greater than it. */
async function* pages<T>(read: (after: string | null) => Promise<T[]>, size: number, keyOf: (row: T) => string = (row) => (row as { id: string }).id): AsyncGenerator<T> {
  let after: string | null = null;
  for (;;) {
    const rows = await read(after);
    for (const row of rows) yield row;
    if (rows.length < size) return;
    after = keyOf(rows[rows.length - 1]!);
  }
}
/** `{ id: { gt: after } }` for the page after `after` (the first page has none), ordered by the same key. */
const gt = (after: string | null, key = 'id') => (after === null ? {} : { [key]: { gt: after } });
const order = (size: number, key = 'id') => ({ orderBy: { [key]: 'asc' as const }, take: size });

type Db = PrismaClient;

const SEP = '\u0000';
/** Rows keyed by (appId, agentId), a page at a time: the key is `appId SEP agentId`. */
const pairAfter = (after: string | null) => {
  if (after === null) return {};
  const [appId, agentId] = after.split(SEP) as [string, string];
  return { OR: [{ appId: { gt: appId } }, { appId, agentId: { gt: agentId } }] };
};
const pairOrder = (size: number) => ({ orderBy: [{ appId: 'asc' as const }, { agentId: 'asc' as const }], take: size });
const pairKey = (r: { appId: string; agentId: string }) => `${r.appId}${SEP}${r.agentId}`;

/** Every stored address of the fields above, with the id of the node the row also names, when it has one. */
async function* storedAddresses(db: Db, size: number): AsyncGenerator<Stored> {
  const live = { status: { in: ['PENDING', 'RUNNING'] as Array<'PENDING' | 'RUNNING'> } };
  for await (const r of pages((a) => db.appRun.findMany({ where: { ...live, ...gt(a) }, select: { id: true, entryNodeUrn: true, entryNodeId: true, curNodeUrn: true }, ...order(size) }), size)) {
    yield { table: 'app_runs', id: r.id, field: 'entry_node_urn', address: r.entryNodeUrn, nodeId: r.entryNodeId };
    if (r.curNodeUrn) yield { table: 'app_runs', id: r.id, field: 'cur_node_urn', address: r.curNodeUrn };
  }
  for await (const r of pages((a) => db.agentSchedule.findMany({ where: { deletedAt: null, ...gt(a) }, select: { id: true, entryNodeUrn: true, entryNodeId: true }, ...order(size) }), size)) {
    yield { table: 'agent_schedules', id: r.id, field: 'entry_node_urn', address: r.entryNodeUrn, nodeId: r.entryNodeId };
  }
  for await (const r of pages((a) => db.agentWebhook.findMany({ where: { deletedAt: null, ...gt(a) }, select: { id: true, entryNodeUrn: true, entryNodeId: true }, ...order(size) }), size)) {
    yield { table: 'agent_webhooks', id: r.id, field: 'entry_node_urn', address: r.entryNodeUrn, nodeId: r.entryNodeId };
  }
  for await (const r of pages((a) => db.webFetchPollBinding.findMany({ where: { cancelledAt: null, ...gt(a, 'jobId') }, select: { jobId: true, entryNodeUrn: true }, ...order(size, 'jobId') }), size, (r) => r.jobId)) {
    yield { table: 'web_fetch_poll_bindings', id: r.jobId, field: 'entry_node_urn', address: r.entryNodeUrn };
  }
  for await (const r of pages((a) => db.triggerDetachment.findMany({ where: gt(a), select: { id: true, entryNodeUrn: true }, ...order(size) }), size)) {
    yield { table: 'trigger_detachments', id: r.id, field: 'entry_node_urn', address: r.entryNodeUrn };
  }
  for await (const r of pages((a) => db.agent.findMany({ where: { deletedAt: null, bootPromptUrn: { not: null }, ...gt(a) }, select: { id: true, bootPromptUrn: true, bootPromptNodeId: true }, ...order(size) }), size)) {
    yield { table: 'agents', id: r.id, field: 'boot_prompt_urn', address: r.bootPromptUrn!, nodeId: r.bootPromptNodeId };
  }
  for await (const r of pages((a) => db.worker.findMany({ where: { bootPromptUrn: { not: null }, ...gt(a) }, select: { id: true, bootPromptUrn: true, bootPromptNodeId: true }, ...order(size) }), size)) {
    yield { table: 'workers', id: r.id, field: 'boot_prompt_urn', address: r.bootPromptUrn!, nodeId: r.bootPromptNodeId };
  }
  for await (const r of pages((a) => db.appAgent.findMany({ where: { bootPromptUrn: { not: null }, ...pairAfter(a) }, select: { appId: true, agentId: true, bootPromptUrn: true, bootPromptNodeId: true }, ...pairOrder(size) }), size, pairKey)) {
    yield { table: 'app_agents', id: `${r.appId}/${r.agentId}`, field: 'boot_prompt_urn', address: r.bootPromptUrn!, nodeId: r.bootPromptNodeId };
  }
  for await (const r of pages((a) => db.appAgentCustomization.findMany({ where: { bootPromptUrn: { not: null }, ...pairAfter(a) }, select: { appId: true, agentId: true, bootPromptUrn: true, bootPromptNodeId: true }, ...pairOrder(size) }), size, pairKey)) {
    yield { table: 'app_agent_customizations', id: `${r.appId}/${r.agentId}`, field: 'boot_prompt_urn', address: r.bootPromptUrn!, nodeId: r.bootPromptNodeId };
  }
}

/** An address that does not parse opens nothing; a database fault is not that, and propagates. */
async function opens(db: Db, address: string): Promise<boolean> {
  try { return (await includeUrnTarget(db, address)) !== null; }
  catch (error) {
    // A typed URN fault (URN_NOT_QUALIFIED and its kind) is the address not being one.
    if (error instanceof Error && /^URN_/.test(String((error as { code?: unknown }).code ?? ''))) return false;
    throw error;
  }
}

async function nodeIsLive(db: Db, id: string): Promise<boolean> {
  return (await db.node.findFirst({ where: { id, deletedAt: null, memory: { deletedAt: null } }, select: { id: true } })) !== null;
}

type Trigger = { id: string; appId: string; userId: string | null; organizationId: string; agentId: string | null; aiConfigName: string | null; automationPin: unknown };

/** One trigger's pin: parsed, counted by format, and captured again as a run captures it. Counts into `report`; an unexpected error propagates to the caller. */
async function checkPin(db: Db, log: (line: string) => void, report: StoredAddressesReport, kind: string, t: Trigger): Promise<void> {
  let pin;
  try { pin = parseAutomationPin(t.automationPin); }
  catch (error) {
    if (!(error instanceof AutomationPinError)) throw error;
    if (t.automationPin === null || error.code === 'AUTOMATION_UNADOPTED') report.pins.unadopted += 1;
    else { report.pins.unreadable += 1; log(`${TAG}.pin_unreadable kind=${kind} id=${t.id} app=${t.appId}`); }
    return;
  }
  const v3 = pin.format === 'hadron-automation-pin-v3';
  if (v3) { report.pins.v3 += 1; log(`${TAG}.v3_pin kind=${kind} id=${t.id} app=${t.appId} org=${t.organizationId}`); } else report.pins.v4 += 1;
  let reason: string | null = null;
  try {
    const current = await captureAutomationPin(db, t.appId, t.userId, pin.format === 'hadron-automation-pin-v3' ? pin.entry : pin.entryId, { organizationId: t.organizationId },
      runAuthContext({ id: t.id, appId: t.appId, userId: t.userId, organizationId: t.organizationId }), configSelection(t), { format: pin.format });
    if (current.hash !== pin.hash) reason = 'hash_differs';
  } catch (error) {
    if (!(error instanceof AutomationPinError || error instanceof NodeNotFoundError)) throw error;
    reason = 'graph_unavailable';
  }
  if (reason) {
    report.pins.noLongerMatch += 1;
    log(`${TAG}.pin_no_longer_matches kind=${kind} id=${t.id} app=${t.appId} format=${v3 ? 'v3' : 'v4'} reason=${reason}`);
  }
}

export async function checkStoredAddresses(db: Db, log: (line: string) => void, options: CheckOptions = {}): Promise<StoredAddressesReport> {
  const size = options.pageSize ?? PAGE;
  const report: StoredAddressesReport = { unopened: 0, checkErrors: 0, pins: { triggers: 0, v3: 0, v4: 0, unadopted: 0, unreadable: 0, noLongerMatch: 0 } };
  for await (const s of storedAddresses(db, size)) {
    if (await opens(db, s.address)) continue;
    report.unopened += 1;
    const byId = s.nodeId === undefined ? 'n/a' : s.nodeId === null ? 'none' : (await nodeIsLive(db, s.nodeId)) ? 'live' : 'gone';
    log(`${TAG}.unopened table=${s.table} id=${s.id} field=${s.field} by_id=${byId} address=${JSON.stringify(s.address)}`);
  }
  const sel = { id: true, appId: true, userId: true, organizationId: true, agentId: true, aiConfigName: true, automationPin: true } as const;
  const kinds: Array<[string, (after: string | null) => Promise<Trigger[]>]> = [
    ['SCHEDULE', (a) => db.agentSchedule.findMany({ where: { deletedAt: null, ...gt(a) }, select: sel, ...order(size) }) as Promise<Trigger[]>],
    ['WEBHOOK', (a) => db.agentWebhook.findMany({ where: { deletedAt: null, ...gt(a) }, select: sel, ...order(size) }) as Promise<Trigger[]>],
  ];
  for (const [kind, read] of kinds) {
    for await (const t of pages(read, size)) {
      report.pins.triggers += 1;
      try { await checkPin(db, log, report, kind, t); }
      catch (error) {
        // One pin that cannot be checked does not end the scan, and does not pass it: it is listed, counted and the exit code is 1.
        report.checkErrors += 1;
        const name = error instanceof Error ? error.constructor.name : typeof error;
        const code = (error as { code?: unknown } | null)?.code;
        log(`${TAG}.pin_check_error kind=${kind} id=${t.id} app=${t.appId} error=${/^\w+$/.test(name) ? name : 'unknown'}${typeof code === 'string' && /^\w+$/.test(code) ? ` code=${code}` : ''}`);
      }
    }
  }
  const p = report.pins;
  log(`${TAG}.pins triggers=${p.triggers} v3=${p.v3} v4=${p.v4} unadopted=${p.unadopted} unreadable=${p.unreadable} no_longer_match=${p.noLongerMatch} check_errors=${report.checkErrors}`);
  return report;
}

export async function main(argv: readonly string[], io: StoredAddressesIo): Promise<number> {
  if (argv.length !== 0) {
    io.log(`${TAG}.usage: (no arguments; read-only; a production server needs its own authorizations-register row)`);
    return 2;
  }
  if (!io.env.DATABASE_URL) {
    io.log(`${TAG}.database_url_missing`);
    return 2;
  }
  let db: PrismaClient | undefined;
  try {
    db = new PrismaClient({ datasourceUrl: io.env.DATABASE_URL });
    const report = await checkStoredAddresses(db, io.log);
    io.log(`${TAG} read_only unopened=${report.unopened} pins_no_longer_match=${report.pins.noLongerMatch} pins_unreadable=${report.pins.unreadable} check_errors=${report.checkErrors} v3_pins=${report.pins.v3}`);
    return report.unopened > 0 || report.pins.noLongerMatch > 0 || report.pins.unreadable > 0 || report.checkErrors > 0 ? 1 : 0;
  } catch (error) {
    // The class and code only, never the message: it can carry the URL.
    const name = error instanceof Error ? error.constructor.name : typeof error;
    const code = (error as { code?: unknown } | null)?.code;
    io.log(`${TAG}.failed error=${/^\w+$/.test(name) ? name : 'unknown'}${typeof code === 'string' && /^\w+$/.test(code) ? ` code=${code}` : ''}`);
    return 1;
  } finally {
    await db?.$disconnect().catch(() => {});
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2), { env: process.env, log: (line) => console.log(line) })
    .then((code) => { process.exitCode = code; })
    .catch(() => { console.log(`${TAG}.failed error=unknown`); process.exitCode = 1; });
}

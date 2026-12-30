/**
 * Keep a list of organizations in a COPY of the database and delete everything else (epic #7095).
 *
 *   export DATABASE_URL=<the copy, as the owner of its tables>
 * pnpm tsx scripts/db/keep-organizations.ts plan <input.json> <safety.json> [plan.json]
 *     # writes nothing to the database
 * pnpm tsx scripts/db/keep-organizations.ts mark <safety.json> # once, right after the restore
 *   pnpm tsx scripts/db/keep-organizations.ts apply <input.json> <safety.json> <plan hash>
 *   pnpm tsx scripts/db/keep-organizations.ts check <input.json> <safety.json> [plan.json]
 *
 * Give `check` the file `plan` wrote, made for this input and this database. Without it, links that were broken before
 * the wipe count as findings too,
 * and the scan of the kept rows for a removed organization's id and URN does not run (the plan file holds what they
 * were: keep it private). `check` refuses a plan file whose `removed` no longer fits its `removedHash`, or whose `moved`
 * no longer fits its `movedHash` (#8135; a guard against an accidental edit, not against someone who writes the hash
 * too). A plan file made before `movedHash` is refused: make the plan again.
 * `allowReferences` in input.json lists `table.column:count` entries: that many hits of that scan, which you have read,
 * pass; one more fails. An entry with no hit is shown as `accepted: 0 of M allowed` (#8132) and does not fail.
 * A round that `apply` refuses on this scan costs one full `apply` (#8349): the refusal lists every column over its
 * allowance with its count, not only the first (`removedValues` in keep-organizations/apply.ts reads every column and
 * `apply` refuses with all their lines at once; pinned in keep-organizations.test.ts), and rolls everything back.
 * Read those columns, restore the same dump and carry each as `table.column:count` into `allowReferences` for the next
 * round. The counts hold only for the same dump and the same input: a new dump, a changed plan or a changed `renames`
 * changes them, so read them again. Do not take them from `plan`, which reads the rows before the wipe and the
 * renames. The scan stays in `apply`.
 * A pass of `check` (and of `apply`) does not prove that no kept row mentions a removed organization elsewhere (free
 * text, other spellings): run the search for mentions.
 * The scan reads a removed organization's URN as a URN segment (#8342; `orgUrnPatterns` in
 * keep-organizations/apply.ts), not as a substring as it did before, so a count carried from an older round can only
 * fall. It gives these forms up (#8359, Xan's gate): a bare root (`company`, no `.` or `:`) inside a longer atom
 * (`company-x`, `acme-sub`: another organization's slug may begin with it), in prose (`the company is`), after `=`
 * (`org=company`), before a `/` with no `/` in front of it (`company/x`; `x/company` and `https://company/x` hit), in
 * single quotes or brackets (`'company'`, `[company]`) and as a whole value padded with spaces (` company `); and any
 * removed URN percent-encoded (`hrn%3Anode%3Acompany%3Ax`). A bare root in double quotes counts, a JSON key or prose
 * alike (`He said "company"`). A removed URN with a `.` or `:` counts as a segment anywhere, prose included
 * (`visit gone.test today`, `see hrn:org:company now`); one with a `.` also counts as a host under it (`srv.gone.test`,
 * `a@mail.gone.test`). The search for mentions covers what the scan gives up.
 * With `keepAgents` set (#7862), `check` refuses to run without the plan file, as only the plan names every renamed
 * URN. A moved Agent or memory becomes `<serverOrganization>:<slug>`; where that URN is taken, `renames` in input.json
 * names its new one, old URN -> new URN (#8266), and the plan lists it under `renamedByMap`.
 * A key named twice in input.json is not an error (JSON.parse keeps the last one); `renamedByMap` shows what won (#8302).
 *
 * NEVER on a database that serves people, `plan` and `check` included: they write nothing, but they take memory
 * and hold a snapshot. Every verb refuses a cluster on the list of live ones and a wrong typed name; `mark` and
 * `apply` refuse a second connected session; `apply` also refuses a copy without its own marker and a plan that
 * has changed.
 * `apply` is one transaction, triggers included: to repeat a round, restore the dump again.
 *
 * input.json is `KeepInput` (keep-organizations/engine.ts), safety.json is `Safety` (keep-organizations/apply.ts).
 * Both name real organizations and clusters: keep them out of this public repository.
 *
 * The queries may use several GB of memory (work_mem is 1 GB per step), and the rename of #7862 reads every row with a
 * mention into this process: run it on a host that serves nobody.
 * Output and refusals name organizations, Apps, Agents and handles: keep them out of public places too.
 *
 * Deleted rows stay in free space and WAL. Hand over a fresh dump of the result, not this database's files.
 *
 * Exit codes: 0 done, 1 refused, failed or the check found something, 2 usage.
 */
import { readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import {
  apply,
  check,
  failures,
  type Identity,
  markCopy,
  plan,
  type Safety,
  type ScanTiming,
} from './keep-organizations/apply.js';
import {
  inputDigest,
  type KeepInput,
  KeepRefusal,
  movedDigest,
  type Removed,
  removedDigest,
  STAMP_GROUP,
} from './keep-organizations/engine.js';
import type { Moved } from './keep-organizations/rename.js';

function readJson(path: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new KeepRefusal(`${path}: cannot be read`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new KeepRefusal(`${path}: not valid JSON`);
  }
}

/** Every field present and of its type, and no field beside them: a misspelled one must not be ignored. */
function read<T extends object>(path: string, shape: Record<keyof T & string, 'text' | 'list' | 'list?' | 'map?'>): T {
  const value = readJson(path) as Record<string, unknown>;
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new KeepRefusal(`${path}: not a JSON object`);
  const wrong = [
    ...Object.entries<string>(shape)
      .filter(([k, kind]) =>
        kind === 'text'
          ? typeof value[k] !== 'string' || !value[k]
          : (kind === 'list?' || kind === 'map?') && value[k] === undefined
            ? false
            : kind === 'map?'
              ? typeof value[k] !== 'object' ||
                value[k] === null ||
                Array.isArray(value[k]) ||
                !Object.values(value[k] as object).every((x) => typeof x === 'string')
              : !Array.isArray(value[k]) || !(value[k] as unknown[]).every((x) => typeof x === 'string'),
      )
      .map(([k]) => k),
    ...Object.keys(value).filter((k) => !Object.hasOwn(shape, k)),
  ];
  if (wrong.length) throw new KeepRefusal(`${path}: missing, mistyped or unknown: ${wrong.join(', ')}`);
  return value as T;
}
/** The address is judged by `plan`, `apply` and `check` themselves (#7930), so a caller other than this command cannot
 * skip it. */
function readInput(path: string): KeepInput {
  const input = read<KeepInput>(path, {
    keepOrganizations: 'list',
    fullPeopleOf: 'list',
    people: 'list',
    admins: 'list',
    removeApps: 'list',
    uninstallApps: 'list',
    keepCredentialsOfApps: 'list',
    serverOrganization: 'text',
    serverUrl: 'text',
    allowReferences: 'list?',
    keepAgents: 'list?',
    renames: 'map?',
  });
  // `keepAgents` (#7862) may be left out: an input written before it means none.
  return { ...input, keepAgents: input.keepAgents ?? [] };
}
/** The links `plan` found broken, from a plan made for this same input and, in `check`, this same database: any other
 * file could hide a new one. */
function readPlan(
  path: string,
  input: KeepInput,
): { alreadyBroken: Record<string, number>; identity: Identity; removed: Removed; renamed: string[] } {
  const p = readJson(path) as {
    input?: unknown;
    alreadyBroken?: unknown;
    identity?: unknown;
    removed?: unknown;
    moved?: unknown;
    removedHash?: unknown;
    movedHash?: unknown;
  } | null;
  if (p?.input !== inputDigest(input)) throw new KeepRefusal(`${path}: not a plan for this input`);
  const links = p.alreadyBroken;
  if (
    typeof links !== 'object' ||
    links === null ||
    Array.isArray(links) ||
    !Object.values(links).every((n) => Number.isInteger(n) && (n as number) > 0)
  ) {
    throw new KeepRefusal(`${path}: alreadyBroken is not a list of counts`);
  }
  const who = p.identity as Partial<Identity> | undefined;
  if (
    typeof who !== 'object' ||
    who === null ||
    ![who.database, who.oid, who.cluster].every((x) => typeof x === 'string')
  ) {
    throw new KeepRefusal(`${path}: the plan has no database identity: make the plan again`);
  }
  // #7929: the names of the organizations that went, which the check scans the kept rows for.
  const names = p.removed as { ids?: unknown; urns?: unknown; handles?: unknown } | undefined;
  const list = (x: unknown) => Array.isArray(x) && x.every((t) => typeof t === 'string' && t);
  if (!names || !list(names.ids) || !list(names.urns) || !list(names.handles))
    throw new KeepRefusal(`${path}: removed is not a list of ids, URNs and handles: make the plan again`);
  // #8000 item 2: the plan says what its `removed` hashes to, so an accidental change that hides a term from the scan
  // is refused, not run. This is a guard against mistakes, not against someone who edits the hash too.
  if (p.removedHash === undefined) throw new KeepRefusal(`${path}: the plan has no removedHash: make the plan again`);
  if (p.removedHash !== removedDigest(names as Removed))
    throw new KeepRefusal(`${path}: removed was edited: make the plan again`);
  // The old URNs of the rename (#7862): the check looks for every one of them. Every plan lists them, also an empty
  // list: one without `moved` predates #7862, and so has no `movedHash` either.
  const moved = p.moved;
  if (!Array.isArray(moved) || !moved.every((m) => typeof m?.old === 'string' && typeof m?.new === 'string'))
    throw new KeepRefusal(`${path}: moved is not a list of renames: make the plan again`);
  // #8135 item 2: as for `removed`, a plan file that lost or changed a rename is refused, not run: the check would no
  // longer look for that old URN. A plan from before the hash is refused too. A guard against mistakes, not tampering.
  if (p.movedHash === undefined) throw new KeepRefusal(`${path}: the plan has no movedHash: make the plan again`);
  if (p.movedHash !== movedDigest(moved as Moved[]))
    throw new KeepRefusal(`${path}: moved was edited: make the plan again`);
  return {
    alreadyBroken: links as Record<string, number>,
    identity: who as Identity,
    removed: names as Removed,
    renamed: moved.map((m) => m.old as string),
  };
}
/**
 * What the scan for a removed organization's values did, and what it leaves out (#7929, #8000 items 3 and 6). `null` is
 * "there is no plan": it did not run. The scan runs inside `apply`'s transaction, where a hit must roll the delete
 * back, so its time is printed by `apply` and `check` alike.
 */
function scanNote(removed: Removed | null, scan: ScanTiming): string {
  if (!removed) return "note: no plan file, so the scan for a removed organization's values did not run";
  if (!removed.ids.length && !removed.urns.length && !removed.handles.length)
    return 'note: the plan names no removed organization or person, so the scan had nothing to look for';
  const took = scan.seconds === undefined ? '' : ` in ${scan.seconds.toFixed(1)} s`;
  return (
    `note: scanned the kept rows for ${removed.ids.length} removed id(s), ${removed.urns.length} removed URN(s) ` +
    `and ${removed.handles.length} removed handle(s)${took}; tables emptied by their rule are not scanned; ` +
    'a handle is matched only as the first part of a URN, not as a bare value'
  );
}
/** What a pass of the check does not say (#7930). */
const MENTIONS = 'a pass does not prove that no kept row mentions a removed organization; run the search for mentions';
const readSafety = (path: string) => read<Safety>(path, { liveClusters: 'list', confirm: 'text' });

async function main(argv: string[]): Promise<number> {
  const url = process.env.DATABASE_URL;
  const [verb, ...rest] = argv;
  const wants = new Map([
    ['plan', [2, 3]],
    ['mark', [1]],
    ['apply', [3]],
    ['check', [2, 3]],
  ]).get(verb ?? '');
  if (!url || !wants?.includes(rest.length)) {
    console.error(
      'usage: DATABASE_URL=<copy> keep-organizations.ts plan <input> <safety> [plan.json] | mark <safety> | ' +
        'apply <input> <safety> <plan hash> | check <input> <safety> [plan.json]',
    );
    return 2;
  }
  if (verb === 'mark') {
    await markCopy(url, readSafety(rest[0]));
    console.log('marked as a copy');
    return 0;
  }
  const input = readInput(rest[0]);
  const safety = readSafety(rest[1]);
  if (verb === 'check') {
    // Without the plan, only the named Agents' old URNs could be looked for, not those of what they extend or import.
    if (input.keepAgents.length && !rest[2])
      throw new KeepRefusal('keepAgents is set: give check the plan file, which names every renamed URN');
    const planned = rest[2] ? readPlan(rest[2], input) : undefined;
    const scan: ScanTiming = {};
    // Without the plan nothing says what the removed organizations were: `null`, the scan does not run.
    const { alreadyBroken, identity, removed, renamed } = planned ?? {};
    const found = await check(url, input, safety, alreadyBroken, identity, removed ?? null, renamed ?? [], scan);
    for (const f of found) console.log(f.line);
    console.log(scanNote(planned?.removed ?? null, scan));
    const failed = failures(found);
    console.log(failed.length ? `check FAILED: ${failed.length} finding(s)` : `check passed\n${MENTIONS}`);
    return failed.length ? 1 : 0;
  }
  if (verb === 'plan' && rest[2]) {
    // An existing plan file is replaced, so it must not be one of the two files that were just read.
    let old: string | null = null;
    try {
      old = realpathSync(rest[2]);
    } catch {
      /* a new file */
    }
    if (old && [rest[0], rest[1]].some((path) => realpathSync(path) === old))
      throw new KeepRefusal(`${rest[2]}: is the input or the safety file, and the plan would replace it`);
  }
  const scan: ScanTiming = {};
  const p = verb === 'plan' ? await plan(url, input, safety) : await apply(url, input, rest[2], safety, scan);
  if (verb === 'plan' && rest[2]) {
    rmSync(rest[2], { force: true }); // `mode` counts only for a new file, and `wx` writes to no other
    writeFileSync(rest[2], JSON.stringify(p, null, 2), { mode: 0o600, flag: 'wx' });
  }
  console.log(`the new server belongs to ${input.serverOrganization}, at ${input.serverUrl}`);
  console.log('table, rows before, rows kept');
  for (const [t, n] of Object.entries(p.tables)) if (n.before) console.log(`${t}, ${n.before}, ${n.keep}`);
  console.log(`people: ${p.people.full} in full, ${p.people.stubs} as an empty account`);
  for (const [link, n] of Object.entries(p.lostLinks)) {
    const [column] = link.split(' > ');
    // A stamp column takes the whole stamp with it (#8268 item 6). The count is per link: a signature that loses two
    // stamp columns is on both lines, so the lines are not added up (#8606 item 5).
    const stamp = STAMP_GROUP.columns.some((c) => column === `${STAMP_GROUP.table}.${c}`)
      ? ` (each of these signatures loses its whole stamp, all ${STAMP_GROUP.columns.length} columns, and stays;` +
        ' one that loses more than one stamp column is counted on each of their lines)'
      : '';
    console.log(`lost link: ${link}: ${n}${stamp}`);
  }
  for (const [link, n] of Object.entries(p.alreadyBroken)) console.log(`already broken before the wipe: ${link}: ${n}`);
  for (const name of p.alsoOpensTheSource) console.log(`kept, and also opens the source server: ${name}`);
  for (const name of p.droppedHoldings) console.log(`goes with its Agent, though its owner stays: memory ${name}`);
  for (const m of p.moved) console.log(`moves to ${input.serverOrganization}: ${m.kind} ${m.old} becomes ${m.new}`);
  for (const [column, n] of Object.entries(p.rewrites)) console.log(`renamed URN rewritten: ${column}: ${n}`);
  for (const name of p.approvalsSuperseded)
    console.log(`approval superseded, approve again on the target: node ${name}`);
  for (const name of p.approvalSnapshotRewritten)
    console.log(`approved revision rewritten, reads TAMPERED until approved again on the target: node ${name}`);
  for (const name of p.recompileOnTarget)
    console.log(
      `compiled boot prompt rewritten, recompile and approve on the target before it is served: node ${name}`,
    );
  for (const name of p.notScanned) console.log(`not scanned for renamed URNs, encrypted: memory ${name}`);
  if (p.embeddingsDropped)
    console.log(`vectors of rewritten nodes dropped, built again on the target: ${p.embeddingsDropped}`);
  if (verb === 'apply') console.log(scanNote(p.removed, scan));
  console.log(verb === 'plan' ? `plan ${p.hash}` : `applied, check passed\n${MENTIONS}`);
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    // A refusal is ours to print. Any other message can carry the URL or row content: its name and code only.
    const code = (e as { code?: unknown } | null)?.code;
    const table = (e as { table?: unknown } | null)?.table;
    console.error(
      e instanceof KeepRefusal
        ? `refused: ${e.message}`
        : `failed: ${e instanceof Error ? e.name : typeof e}` +
            `${code ? ` code=${code}` : ''}${table ? ` table=${table}` : ''}`,
    );
    process.exitCode = 1;
  },
);

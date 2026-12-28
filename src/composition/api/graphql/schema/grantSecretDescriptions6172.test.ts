/**
 * #6172: description text only. The published text (introspection of the built schema) states every admitted arm and limit that the
 * code has, and no wording widens one. Each assertion is red on main for the reason the issue gives.
 */
import { describe, expect, it } from 'vitest';
import { buildSchema, introspectionFromSchema, printSchema } from 'graphql';
import { typeDefs } from './typeDefs.js';
import { GrantCreateRefusal } from '../../../../modules/platform/lib/grants/create.js';

const schema = buildSchema(typeDefs);
const flat = (t: string | null | undefined) => (t ?? '').replace(/\s+/g, ' ');
const mutation = (n: string) => flat(schema.getMutationType()!.getFields()[n]!.description);
const inputField = (t: string, f: string) => flat((schema.getType(t) as any).getFields()[f].description);

describe('#6172 withdrawGrantSigningRequest names all three readable arms and keeps the requester condition', () => {
  const d = mutation('withdrawGrantSigningRequest');
  it('lists the worker, manager and read-client issuer arms', () => {
    expect(d).toMatch(/bound worker in its own App/);
    expect(d).toMatch(/person who manages the App/);
    expect(d).toMatch(/issued the grant as a secret's read client while still a participant of the App/);
  });
  it('still requires the requester account and the refusals', () => {
    expect(d).toMatch(/Only the requester account/);
    for (const c of ['SIGNING_REQUEST_NOT_FOUND', 'SIGNING_REQUEST_NOT_REQUESTER', 'SIGNING_REQUEST_ENDED', 'FORBIDDEN']) expect(d).toContain(c);
  });
  it('states the issuer arm as behaviour, citing no rule for it', () => {
    const sentence = d.split('. ').find((x) => /issued the grant/.test(x))!;
    expect(sentence).not.toMatch(/cor:|hrn:node|#\d/);
  });
});

describe('#6172 holderKind and createGrant state every holder arm with its action limit', () => {
  const d = inputField('CreateGrantInput', 'holderKind');
  it.each([
    [/WORKER: a live worker of the App, never for secret\.use/],
    [/AGENT: an agent installed and licensed in the App/],
    [/APP: the App itself .*only for memory\.read, memory\.write and secret\.use/],
    [/memory\.read and memory\.write are held by APP and by nothing else/],
    [/USER: a person who takes part in the App, only for secret\.reveal/],
    [/For a WORKER or AGENT holder, a bound worker session may name only itself \(WORKER\) or its own role agent \(AGENT\)/],
    [/do not let every caller name every kind/],
  ])('holderKind: %s', (re) => expect(d).toMatch(re));
  it('createGrant points the person arm at the same limits and names every holder kind', () => {
    const m = mutation('createGrant');
    expect(m).toMatch(/for any holder CreateGrantInput\.holderKind allows/);
    for (const k of ['a worker of the App', 'an agent installed and licensed in it', 'the App itself for memory.read, memory.write and secret.use', 'a person for secret.reveal']) expect(m).toContain(k);
    expect(m).not.toMatch(/for a worker of the App or an agent installed in it;/);
    for (const k of ['a worker that is retired or not of this App', 'an agent that is deleted or not installed and licensed in this App', 'for memory.read and memory.write an uninstalled one', 'a missing person or a deleted person']) expect(m).toContain(k);
    expect(m).toContain('for itself or its role agent (installed and licensed in the App)');
    expect(m).toContain('a worker session naming a worker or agent other than itself or its role agent');
  });
});

describe('#6172 fixed refusal texts cover every branch that emits them, and echo nothing', () => {
  it('GRANT_REQUESTER_NOT_WORKER names the person arm too', () => {
    const t = new GrantCreateRefusal('GRANT_REQUESTER_NOT_WORKER').message;
    expect(t).toBe('A grant can be requested only by a bound worker session for its own App, or by a person who manages the App and names it.');
  });
  it('GRANT_HOLDER_NOT_ALLOWED is not limited to a worker or an agent', () => {
    const t = new GrantCreateRefusal('GRANT_HOLDER_NOT_ALLOWED').message;
    expect(t).toBe('A grant can be asked for only for a holder of the App that the action allows (a worker or agent holder named by a worker session: only itself or its role agent).');
    expect(t).not.toMatch(/only for a worker of the App or an agent/);
  });
});

describe('#6172 issueSecretReadClient: input description is about issuance, general secret prose is on Secret', () => {
  it('the input type no longer carries the general secret-store prose', () => {
    const d = flat((schema.getType('IssueSecretReadClientInput') as any).description);
    expect(d).toMatch(/issueSecretReadClient/);
    expect(d).toMatch(/nothing takes effect until a person signs the grant/);
    expect(d).not.toMatch(/general secret store|CSS cascade|WRITE-ONLY|versions/);
  });
  it('type Secret carries it', () => {
    const d = flat((schema.getType('Secret') as any).description);
    expect(d).toMatch(/general secret store/);
    expect(d).toMatch(/WRITE-ONLY: no field here ever returns it/);
    expect(d).toMatch(/An App-owned secret is NEVER in that cascade/);
  });
  it('the mutation tells REVEAL from USE, names the action, and says the signature issues', () => {
    const m = mutation('issueSecretReadClient');
    expect(m).toMatch(/"secret\.reveal" in mode REVEAL .* "secret\.use" in mode USE/);
    expect(m).toMatch(/REVEAL's holder is a USER .* a WORKER of the App or an AGENT installed and licensed in it, never APP/);
    expect(m).toMatch(/USE's holder is an AGENT installed and licensed in the App or the App itself, never a person or a worker/);
    expect(m).toMatch(/this mutation grants no read itself/);
    expect(m).toMatch(/one pending grant and its client row, written together/);
    expect(m).not.toMatch(/the holder is a live worker of the App, or the issuer themself/);
  });
});

describe('#6172 the published text is the reviewed text', () => {
  it('introspection and the printed schema both carry the new descriptions', () => {
    const intro = JSON.stringify(introspectionFromSchema(schema));
    const printed = printSchema(schema);
    for (const frag of ['the person who issued the grant as a secret\'s read client', 'this mutation grants no read itself', 'held by APP and by nothing else']) {
      expect(intro.replace(/\s+/g, ' ')).toContain(frag.replace(/\s+/g, ' '));
      expect(flat(printed)).toContain(frag);
    }
  });
});

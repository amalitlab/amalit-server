/** hadron-server#7097 — how an MCP request line is named, and the outcome of a tool call. */
import { describe, expect, it } from 'vitest';
import type { Request } from 'express';
import { newWorkScope, nameWork, runInChildWorkScope, runInWorkScope, setWorkOutcome, type WorkScope } from '../../shared/lib/telemetry/workScope.js';
import {
  finishMcpRequestWork, jsonRpcErrorOutcome, mcpRequestWorkName, noteJsonRpcSent, noteToolCallReached, observeTransportSends,
  toolResultOutcome,
} from './requestWorkName.js';

const req = (method: string, body: unknown) => ({ method, body }) as Request;

describe('#7097 MCP request names and outcomes', () => {
  it('names a protocol method, never a method a client made up', () => {
    expect(mcpRequestWorkName(req('POST', { method: 'initialize' }))).toBe('initialize');
    expect(mcpRequestWorkName(req('POST', { method: 'tools/list' }))).toBe('tools/list');
    expect(mcpRequestWorkName(req('POST', { method: 'mk7097/made-up' }))).toBe('other');
    expect(mcpRequestWorkName(req('POST', [{ method: 'ping' }]))).toBe('batch');
    expect(mcpRequestWorkName(req('POST', { result: {} }))).toBe('response');
    expect(mcpRequestWorkName(req('POST', undefined))).toBe('other');
    expect(mcpRequestWorkName(req('DELETE', undefined))).toBe('session/delete');
  });

  it('takes a tool error code from the start of its text and nothing after it', () => {
    expect(toolResultOutcome({ content: [{ type: 'text', text: 'fine' }] })).toBe('ok');
    expect(toolResultOutcome({ isError: true, content: [{ type: 'text', text: '[session_not_bound] mk7097 …' }] })).toBe('session_not_bound');
    expect(toolResultOutcome({ isError: true, content: [{ type: 'text', text: 'NOT_FOUND: mk7097' }] })).toBe('NOT_FOUND');
    expect(toolResultOutcome({ isError: true, content: [{ type: 'text', text: 'Memory mk7097 not found.' }] })).toBe('TOOL_ERROR');
    expect(toolResultOutcome({ isError: true })).toBe('TOOL_ERROR');
  });

  it('names a thrown JSON-RPC error by its code, or its typed refusal code', () => {
    expect(jsonRpcErrorOutcome({ code: -32602, message: 'Tool mk7097 not found' })).toBe('INVALID_PARAMS');
    expect(jsonRpcErrorOutcome({ code: -32000, data: { code: 'CALL_DEADLINE' } })).toBe('CALL_DEADLINE');
    expect(jsonRpcErrorOutcome({ code: -32000, data: { code: 'mk7097 lower' } })).toBe('INTERNAL_ERROR');
    expect(jsonRpcErrorOutcome(new Error('x'))).toBe('INTERNAL_ERROR');
  });
});

const refusal = (id: unknown, code = -32602) => ({ jsonrpc: '2.0', id, error: { code, message: 'mk7162 text' } });
const call = (id: number, name = 'hadron_whoami') => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name } });
const post = (body: unknown) => ({ method: 'POST', body }) as Request;

/** Run `fn` in a fresh MCP request scope and return the scope. */
async function inRequest(fn: (scope: WorkScope) => void | Promise<void>): Promise<WorkScope> {
  const scope = newWorkScope('mcp');
  await runInWorkScope(scope, async () => { await fn(scope); });
  return scope;
}

describe('#7162 noteJsonRpcSent', () => {
  it('is a no-op outside a request scope, and for a message that is no error answer to an id', async () => {
    expect(() => noteJsonRpcSent(refusal(1))).not.toThrow();
    const scope = await inRequest(() => {
      noteJsonRpcSent({ jsonrpc: '2.0', id: 1, result: {} });
      noteJsonRpcSent({ jsonrpc: '2.0', error: { code: -32600 } }); // no id
      noteJsonRpcSent({ jsonrpc: '2.0', id: 1, error: 'text' }); // not an error object
      noteJsonRpcSent({ jsonrpc: '2.0', id: {}, error: { code: -32600 } }); // an id that is neither string nor number
      noteJsonRpcSent(null);
    });
    finishMcpRequestWork(post(call(1)), scope);
    expect(scope.children).toHaveLength(0);
    expect(scope.outcome).toBeNull();
  });

  it('keeps the first error answered to an id, and only its code', async () => {
    const scope = await inRequest(() => { noteJsonRpcSent(refusal(1, -32602)); noteJsonRpcSent(refusal(1, -32601)); });
    finishMcpRequestWork(post(call(1)), scope);
    expect(scope.children.map((c) => [c.name, c.outcome])).toEqual([['tools/call (refused)', 'INVALID_PARAMS']]);
    expect(scope.children.map((c) => `${c.name} ${c.outcome}`).join()).not.toContain('mk7162');
  });
});

describe('#7162 finishMcpRequestWork', () => {
  it('gives a refused tools/call a line of its own, and none to a call that reached its handler', async () => {
    const scope = await inRequest(async () => {
      noteJsonRpcSent(refusal(1));
      noteJsonRpcSent(refusal(2));
      await runInChildWorkScope(async () => { noteToolCallReached(2); nameWork('hadron_whoami', 'tools/call'); setWorkOutcome('TOOL_ERROR'); });
    });
    finishMcpRequestWork(post([call(1), call(2)]), scope);
    expect(scope.name).toBe('batch');
    expect(scope.children.map((c) => c.name).sort()).toEqual(['hadron_whoami', 'tools/call (refused)']);
  });

  it('writes no line of its own for a refused method that rides in a batch beside a tool call', async () => {
    const scope = await inRequest(async () => {
      noteJsonRpcSent(refusal(2, -32601));
      await runInChildWorkScope(async () => { noteToolCallReached(1); nameWork('hadron_whoami', 'tools/call'); setWorkOutcome('ok'); });
    });
    finishMcpRequestWork(post([call(1), { jsonrpc: '2.0', id: 2, method: 'mk7162/made-up' }]), scope);
    expect(scope.children.map((c) => c.name)).toEqual(['hadron_whoami']);
  });

  it('a request with no tool call takes the first error it was answered with, unless it already failed', async () => {
    const answered = await inRequest(() => { noteJsonRpcSent(refusal(4, -32601)); noteJsonRpcSent(refusal(5, -32602)); });
    finishMcpRequestWork(post({ jsonrpc: '2.0', id: 4, method: 'mk7162/made-up' }), answered);
    expect(answered.name).toBe('other');
    expect(answered.outcome).toBe('METHOD_NOT_FOUND');

    const failed = await inRequest(() => { noteJsonRpcSent(refusal(4, -32601)); setWorkOutcome('HTTP_400'); });
    finishMcpRequestWork(post({ jsonrpc: '2.0', id: 4, method: 'mk7162/made-up' }), failed);
    expect(failed.outcome).toBe('HTTP_400');
  });

  it('does not rename a request that inner code named, and names the others from the request', async () => {
    const named = await inRequest(() => { nameWork('initialize', 'initialize'); });
    finishMcpRequestWork(post({ method: 'tools/list' }), named);
    expect(named.name).toBe('initialize');
    const unnamed = await inRequest(() => {});
    finishMcpRequestWork(post({ method: 'tools/list' }), unnamed);
    expect(unnamed.name).toBe('tools/list');
  });

  it('a failure while adding the refused lines does not skip the name or the outcome', async () => {
    const scope = await inRequest(() => { noteJsonRpcSent(refusal(4, -32601)); });
    // A body whose own iteration throws: the refused-lines step fails, naming and the outcome still run.
    const body = new Proxy([call(1)], { get: (target, key) => { if (key === Symbol.iterator) throw new Error('mk7162 body'); return Reflect.get(target, key); } });
    expect(() => finishMcpRequestWork(post(body), scope)).not.toThrow();
    expect(scope.name).toBe('batch');
    expect(scope.outcome).toBe('METHOD_NOT_FOUND');
  });
});

describe('#7162 observeTransportSends', () => {
  it('reports every message once, and wrapping the same transport twice does not report twice', async () => {
    const sent: unknown[] = [];
    const seen: unknown[] = [];
    const transport = { send: async (message: unknown) => { sent.push(message); } };
    observeTransportSends(transport, (message) => { seen.push(message); });
    observeTransportSends(transport, (message) => { seen.push(message); });
    await transport.send({ id: 1 });
    expect(sent).toEqual([{ id: 1 }]);
    expect(seen).toEqual([{ id: 1 }]);
  });

  it('sends whatever the observer does, including when it throws', async () => {
    const sent: unknown[] = [];
    const transport = { send: async (message: unknown) => { sent.push(message); } };
    observeTransportSends(transport, () => { throw new Error('mk7162 observer'); });
    await expect(transport.send({ id: 2 })).resolves.toBeUndefined();
    expect(sent).toEqual([{ id: 2 }]);
  });
});

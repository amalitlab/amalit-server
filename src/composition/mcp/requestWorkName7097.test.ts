/** hadron-server#7097 — how an MCP request line is named, and the outcome of a tool call. */
import { describe, expect, it } from 'vitest';
import type { Request } from 'express';
import { jsonRpcErrorOutcome, mcpRequestWorkName, toolResultOutcome } from './requestWorkName.js';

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

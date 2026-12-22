/**
 * Express's final error handler (#1789, cor:api:260:01) of the full server: the frame's handler
 * (`src/composition/frame/faultTail.ts`) with `platform`'s superseded-session refusal answered first.
 *
 * It lives in the composition because it is where three modules' answers meet: `platform`'s superseded-session
 * refusal, `auth`'s store-busy fault, and the generic envelope of `shared/lib/internalFault.ts` for everything else.
 * `shared` imports no module (#6153, Q4), so the handler that knows the typed faults cannot sit beside the envelope.
 * The server mounts the same responders through `mountFaultTail`; this name is kept for the tests that mount the
 * handler alone.
 */
import type { ErrorRequestHandler } from 'express';
import { respondSessionSuperseded } from '../../modules/platform/lib/sessionSuperseded.js';
import { faultErrorHandler, type FaultResponder } from '../frame/faultTail.js';

/** The responders the full server answers before `auth`'s store-busy fault, in order. */
export const FULL_SERVER_FAULT_RESPONDERS: readonly FaultResponder[] = [respondSessionSuperseded];

/** Express's final error handler of the full server. */
export const internalFaultErrorHandler: ErrorRequestHandler = faultErrorHandler(FULL_SERVER_FAULT_RESPONDERS);

import { randomUUID } from 'node:crypto';

import type { Logger } from '../logging/types.ts';
import { requestLogFields } from '../shared/identity.ts';
import {
  assertClientRequestId,
  describeValue,
  messageOf,
} from '../shared/validation.ts';
import {
  AUTH_REQUIRED,
  AuthenticationRequiredError,
  FORBIDDEN,
  ForbiddenError,
  FRAMEWORK_SERVER_BUSY,
  ServerBusyError,
  UnknownHandlerError,
} from '../shared/wire-codes.ts';
import type { StorageBackend } from '../storage/types.ts';
import type {
  AccessContext,
  DispatchMeta,
  DispatchResult,
  Handler,
  HandlerAccess,
  HandlerOptions,
} from './dispatcher-context.ts';
import {
  assertActive,
  assertSessionChangeAllowed,
  recordEvent,
  recordSessionChange,
} from './dispatcher-scope.ts';
import type { SessionChangeHolder } from './dispatcher-scope.ts';
import { ServerExecution, type Admission } from './execution.ts';
import type { WorkLimits } from './work.ts';

export type {
  AccessContext,
  DispatchResult,
  Handler,
  HandlerAccess,
  HandlerOptions,
  RequestContext,
} from './dispatcher-context.ts';

export interface DispatcherOptions {
  backend: StorageBackend;
  timeoutMs: number;
  /** After the Session check, before the transaction, under the same deadline. */
  authorize?: (
    ctx: AccessContext,
    method: string,
    payload: unknown,
  ) => boolean | Promise<boolean>;
  maxPendingRequests?: number;
  maxEventsPerRequest?: number;
  createRequestId?: () => string;
  logger?: Logger;
}

interface HandlerEntry {
  readonly handler: Handler;
  readonly extension?: string;
  readonly access: HandlerAccess;
  readonly mayChangeSession: boolean;
}

/** The numeric prefix cannot contain a colon; requestId may contain anything. */
function dispatchKey(requestId: string, attemptId: number): string {
  return `${attemptId}:${requestId}`;
}

/** Request-specific gates, identity and routing changes. Never owns the backend. */
export class Dispatcher {
  readonly execution: ServerExecution;
  private readonly createRequestId: () => string;
  private readonly authorize: DispatcherOptions['authorize'];
  private readonly handlers = new Map<string, HandlerEntry>();
  private readonly inFlight = new Map<string, Admission>();
  private sealed = false;
  private conflict?: string;

  constructor(options: DispatcherOptions & WorkLimits) {
    this.execution = new ServerExecution(options);
    this.createRequestId = options.createRequestId ?? randomUUID;
    this.authorize = options.authorize;
  }

  register(name: string, handler: Handler, options?: HandlerOptions): void {
    if (this.sealed || !this.execution.accepting) {
      throw new Error(`registration closed for "${name}"`);
    }
    const previous = this.handlers.get(name);
    if (previous !== undefined) {
      // Do not share a mutable Error with a hook that can catch and rewrite it.
      const conflict = `duplicate method "${name}": extension "${previous.extension ?? '<unowned>'}" conflicts with "${options?.extension ?? '<unowned>'}"`;
      this.conflict ??= conflict;
      throw new Error(conflict);
    }
    const access = options?.access;
    if (access !== undefined && access !== 'public' && access !== 'session') {
      throw new TypeError(
        `access must be 'public' or 'session', got ${describeValue(access)}`,
      );
    }
    const mayChangeSession = options?.mayChangeSession;
    if (
      mayChangeSession !== undefined &&
      typeof mayChangeSession !== 'boolean'
    ) {
      throw new TypeError(
        `mayChangeSession must be a boolean, got ${describeValue(mayChangeSession)}`,
      );
    }
    this.handlers.set(name, {
      handler,
      access: access ?? 'session',
      mayChangeSession: mayChangeSession ?? false,
      extension: options?.extension,
    });
  }

  seal(): void {
    this.sealed = true;
    if (this.conflict) throw new Error(this.conflict);
  }

  extensionOf(method: string): string | undefined {
    return this.handlers.get(method)?.extension;
  }

  /** Both entry points reserve before access checks. IPC refusals are data,
   * not exceptions: throwing from an inbox handler would retire the Server. */
  admitRequest(
    name: string,
    meta: DispatchMeta,
  ): Admission | { code: typeof FRAMEWORK_SERVER_BUSY; message: string } {
    const requestId = meta.requestId ?? this.createRequestId();
    const entry = this.execution.admitRequest(requestId);
    if (!('limit' in entry)) return entry;

    const code = FRAMEWORK_SERVER_BUSY;
    const message = 'server request capacity exhausted';
    this.execution.logger.warn(
      {
        ...requestLogFields({
          requestId,
          connectionId: meta.connectionId ?? '',
          clientRequestId: meta.clientRequestId,
          sessionId: meta.sessionId,
        }),
        extension: this.extensionOf(name),
        code,
        reason: message,
        ...entry,
      },
      'request refused',
    );
    return { code, message };
  }

  async dispatch(
    name: string,
    payload: unknown,
    meta: DispatchMeta,
    admission?: Admission,
  ): Promise<DispatchResult> {
    assertClientRequestId(meta.clientRequestId);
    const entry = admission ?? this.admitRequest(name, meta);
    if ('code' in entry) throw new ServerBusyError(entry.message);
    let key: string | undefined;
    try {
      const requestId = entry.id;
      key = dispatchKey(requestId, meta.attemptId);
      this.inFlight.set(key, entry);
      const registered = this.handlers.get(name);
      const identity = {
        requestId,
        connectionId: meta.connectionId ?? '',
        ...(meta.clientRequestId === undefined
          ? {}
          : { clientRequestId: meta.clientRequestId }),
        sessionId: meta.sessionId,
        extension: registered?.extension,
      };
      const fields = requestLogFields(identity);
      if (identity.extension !== undefined) {
        fields.extension = identity.extension;
      }
      const logger = this.execution.logger.child(fields);
      if (entry.cancellation) throw entry.cancellation;
      if (registered === undefined) {
        logger.warn({ method: name }, 'dispatch rejected: unknown method');
        throw new UnknownHandlerError(name);
      }
      if (registered.access !== 'public' && !identity.sessionId) {
        logger.warn(
          { code: AUTH_REQUIRED, method: name },
          'dispatch rejected: session required',
        );
        throw new AuthenticationRequiredError(name);
      }
      const change: SessionChangeHolder = {};
      const policy = this.authorize;
      const { result, buffer } = await this.execution.execute(entry, {
        method: name,
        timeoutMs: meta.timeoutMs,
        logger,
        authorize:
          policy &&
          ((signal, check) =>
            decideAccess(
              policy,
              { ...identity, signal, logger },
              name,
              payload,
              check,
            )),
        invoke: (context, scope, events) =>
          registered.handler(
            {
              ...identity,
              ...context,
              bindSession: (sessionId) => {
                assertSessionChangeAllowed(registered.mayChangeSession);
                assertActive(scope);
                if (typeof sessionId !== 'string' || sessionId.length === 0) {
                  throw new Error(
                    'bindSession requires a non-empty session id',
                  );
                }
                recordSessionChange(change, { type: 'bind', sessionId });
              },
              unbindSession: () => {
                assertSessionChangeAllowed(registered.mayChangeSession);
                assertActive(scope);
                recordSessionChange(change, { type: 'unbind' });
              },
              emit: (event, value) =>
                recordEvent(
                  events,
                  scope,
                  { kind: 'connection', connectionId: identity.connectionId },
                  event,
                  value,
                ),
            },
            payload,
          ),
      });
      const outcome: DispatchResult = { result };
      if (change.value !== undefined) {
        outcome.sessionChange = change.value;
        logger.debug(
          { sessionChange: change.value },
          'session change recorded',
        );
      }
      if (buffer.events.length > 0) outcome.events = buffer.events;
      return outcome;
    } catch (error) {
      // A setup hook can cancel and then throw before Admission.start runs.
      throw entry.cancellation ?? error;
    } finally {
      // Method, access and setup failures can settle without entering execute.
      entry.settle();
      // A new local attempt may already have reused this key.
      if (key !== undefined && this.inFlight.get(key) === entry) {
        this.inFlight.delete(key);
      }
      if (admission === undefined) entry.release();
    }
  }

  cancel(requestId: string, code: string, attemptId: number): boolean {
    const entry = this.inFlight.get(dispatchKey(requestId, attemptId));
    return entry?.cancel(code) !== undefined;
  }
}

async function decideAccess(
  authorize: NonNullable<DispatcherOptions['authorize']>,
  context: AccessContext,
  method: string,
  payload: unknown,
  check: () => void,
): Promise<void> {
  let allowed: unknown;
  try {
    allowed = await authorize(context, method, payload);
  } catch (error) {
    // A policy exception is never a public business refusal.
    throw new Error(
      `access policy failed for "${method}": ${messageOf(error)}`,
      { cause: error },
    );
  }
  check();
  if (allowed === true) return;
  if (allowed === false) {
    context.logger.warn(
      { code: FORBIDDEN, method },
      'dispatch rejected: access denied',
    );
    throw new ForbiddenError(method);
  }
  throw new Error(
    `access policy for "${method}" returned ${describeValue(allowed)}; expected a boolean`,
  );
}

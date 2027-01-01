import type { Logger } from '../logging/types.ts';
import { messageOf } from '../shared/validation.ts';
import { checkBackendCapabilities } from '../storage/capabilities.ts';
import { degradations } from '../storage/degradations.ts';
import { unmetRequirements } from '../storage/requirements.ts';
import type { StorageBackend, StorageCapabilities } from '../storage/types.ts';
import { Dispatcher } from './dispatcher.ts';
import { executionLimits, type ServerExecution } from './execution.ts';
import type { ExtensionRegistrar } from './extension.ts';
import type { ServerProcessOptions } from './server-process-options.ts';
import { ServerResources } from './server-resources.ts';
import type { Trigger } from './work-permit.ts';

/**
 * The process could not reach the readiness barrier: backend creation, the
 * capability self-check, an Extension's unmet requirements or its `register`
 * failed. `ready` was not sent, so Portal must not have started delivering
 * requests.
 */
export class ServerStartupError extends Error {
  readonly code = 'SERVER_STARTUP_FAILED';
  readonly reason: string;

  constructor(reason: string) {
    super(`server process failed to start: ${reason}`);
    this.name = 'ServerStartupError';
    this.reason = reason;
  }
}

/** The stop that ended a start before `ready`. */
export type StartupAbortTrigger = 'shutdown' | 'channel-closed' | 'parent-gone';

/**
 * The reason a startup hook's `signal` aborts with. One code for every stop,
 * like the other process errors; `trigger` tells the stops apart, so a hook
 * branches on it rather than on the message.
 */
export class ServerStartupAbortedError extends Error {
  readonly code = 'SERVER_STARTUP_ABORTED';
  readonly trigger: StartupAbortTrigger;
  readonly reason: string;

  constructor(trigger: StartupAbortTrigger, reason: string) {
    super(`server startup aborted by ${trigger}: ${reason}`);
    this.name = 'ServerStartupAbortedError';
    this.trigger = trigger;
    this.reason = reason;
  }
}

/** The running pieces a started Server hands to the process that owns it. */
export interface Runtime {
  readonly dispatcher: Dispatcher;
  readonly triggers: readonly Trigger[];
  readonly execution: ServerExecution;
  readonly resources: ServerResources;
  readonly capabilities: StorageCapabilities;
}

/** What a completed startup hands back to the process that owns the lifecycle. */
export interface StartupResult {
  readonly runtime: Runtime;
  /** Extensions that were skipped for unmet capabilities. */
  readonly skippedExtensions: number;
}

export interface StartupDeps {
  readonly options: ServerProcessOptions;
  readonly logger: Logger;
  /**
   * Called in the turn a step fails, before the failure is logged. The caller
   * sees the rejection only a microtask later, and a stop in between must
   * already find the start failed instead of taking it over.
   */
  readonly onFailure: () => void;
}

/** Registration runs only after activation. Shutdown owns cleanup even when
 * startup fails, so it can use the same deadline for every acquired resource. */
export class ServerStartup {
  readonly resources: ServerResources;
  private readonly stop = new AbortController();

  constructor(private readonly deps: StartupDeps) {
    this.resources = new ServerResources(deps.logger);
  }

  get released(): boolean {
    return this.stop.signal.aborted;
  }

  async run(): Promise<StartupResult> {
    const { options, logger } = this.deps;
    let limits: ReturnType<typeof executionLimits>;
    try {
      limits = executionLimits(options);
    } catch (error) {
      throw this.failure(error);
    }
    if (this.released) throw releasedError();
    let backend: StorageBackend;
    try {
      // Read once before open checks the signal: the getter can stop startup,
      // and a throw must claim the failure before a same-turn disconnect.
      const createBackend = options.createBackend;
      backend = await this.resources.open(
        (context) => Reflect.apply(createBackend, options, [context]),
        this.stop.signal,
      );
    } catch (error) {
      throw this.failure(
        new ServerStartupError(
          `storage backend could not be created: ${messageOf(error)}`,
        ),
      );
    }
    if (this.released) {
      throw releasedError();
    }
    let runtime: Runtime;
    let skippedExtensions: number;
    let totalExtensions: number;
    try {
      // The backend self-checks its declaration before any
      // handler can see it. A declaration the framework cannot reason about is
      // refused here, not degraded into undefined later.
      const checked = checkBackendCapabilities(backend.capabilities());
      if (!checked.ok) {
        throw new ServerStartupError(
          `storage capability self-check failed: ${checked.reason}`,
        );
      }
      // A backend weaker than the strongest level is a degradation,
      // reported once per dimension here so it stays at startup volume. The
      // `ready` info line below carries the full declaration; these lines carry
      // what each shortfall costs the business. Both are needed: one for the
      // whole picture, one per consequence.
      for (const degradation of degradations(checked.capabilities)) {
        logger.warn(
          {
            capability: degradation.capability,
            declared: degradation.declared,
            consequence: degradation.consequence,
          },
          'storage capability degraded',
        );
      }
      const dispatcher = new Dispatcher({
        backend,
        ...limits,
        authorize: options.authorize,
        logger,
      });
      const triggers: Trigger[] = [];
      runtime = {
        dispatcher,
        triggers,
        execution: dispatcher.execution,
        resources: this.resources,
        capabilities: checked.capabilities,
      };
      // Every Extension is checked against the backend and
      // registered before Portal can deliver anything.
      try {
        const { extensions, allowWork } = options;
        totalExtensions = extensions.length;
        skippedExtensions = await registerExtensions(
          { extensions, allowWork },
          triggers,
          dispatcher,
          checked.capabilities,
          logger,
          this.stop.signal,
          this.resources,
        );
      } finally {
        // A recorded conflict takes precedence even if a hook replaced the
        // original error or a later extension failed for another reason.
        dispatcher.seal();
      }
    } catch (error) {
      throw this.failure(error);
    }
    if (this.released) {
      throw releasedError();
    }
    if (skippedExtensions > 0 && skippedExtensions === totalExtensions) {
      // Still ready: a Server with no handlers answers every request with
      // UNKNOWN_METHOD, which is diagnosable, whereas refusing to start would
      // take down a process the Portal is waiting on. The line is the signal.
      logger.warn(
        { total: totalExtensions, skipped: skippedExtensions },
        'no extension registered: every extension was skipped',
      );
    }
    // The readiness barrier is the caller's: it is crossed only
    // once a request handler exists and the process is active, which cannot be
    // known here. The caller logs and sends `ready` together, so this line would
    // otherwise claim readiness before the wire did.
    if (this.released) throw releasedError();
    this.resources.attach(runtime.execution);
    return { runtime, skippedExtensions };
  }

  release(trigger: StartupAbortTrigger, reason: string): void {
    this.resources.markStopping();
    this.stop.abort(new ServerStartupAbortedError(trigger, reason));
  }

  private failure(error: unknown): Error {
    if (this.released) return releasedError();
    this.resources.markStopping();
    this.deps.onFailure();
    return reportStartupFailure(error, this.deps.logger);
  }
}

function releasedError(): Error {
  return new Error('server startup was released before ready');
}

/**
 * Checks each Extension against the backend declaration and registers the
 * ones it satisfies. Returns how many were skipped.
 *
 * A skipped Extension never has its `register` called, so none of its
 * handlers exist; one Extension being skipped does not affect the others. A
 * `required` Extension that fails is different: the process cannot run
 * without it, so startup is refused before `ready`.
 *
 * Stops at the first `register` still pending when `released` aborts.
 */
async function registerExtensions(
  {
    extensions,
    allowWork,
  }: Pick<ServerProcessOptions, 'extensions' | 'allowWork'>,
  triggers: Trigger[],
  dispatcher: Dispatcher,
  capabilities: StorageCapabilities,
  logger: Logger,
  released: AbortSignal,
  resources: ServerResources,
): Promise<number> {
  let skipped = 0;
  for (const extension of extensions) {
    if (released.aborted) break;
    const unmet = unmetRequirements(capabilities, extension.requires ?? {});
    if (unmet.length === 0) {
      const owner = extension.name;
      // Capture the method before checking for a stop. Reflect.apply restores
      // the receiver without bind inspecting the hook's name or length.
      const register = Reflect.get(extension, 'register');
      if (released.aborted) break;
      const hook = resources.hook(owner, released);
      const registrar: ExtensionRegistrar = {
        register: (method, handler, options) => {
          const registration = { ...options, extension: owner };
          hook.assertOpen(method);
          dispatcher.register(method, handler, registration);
        },
      };
      try {
        const step = Reflect.apply(register, extension, [
          registrar,
          hook.context,
        ]);
        // Synchronous registration must lose its authority before even a
        // queued microtask can run. For async hooks revoke at settlement.
        if (step !== undefined) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- registration order determines resource acquisition order
          await untilReleased(hook.track(step), released);
        }
      } finally {
        hook.revoke();
      }
      if (released.aborted) {
        return skipped;
      }
      const start = extension.startWork;
      if (start !== undefined) {
        if (allowWork?.(extension) !== true) {
          throw new ServerStartupError(
            `extension "${owner}" is not approved for internal work`,
          );
        }
        triggers.push({ owner, start: start.bind(extension) });
      }
      logger.info({ extension: owner }, 'extension registered');
      continue;
    }
    if (extension.required === true) {
      logger.error(
        { extension: extension.name, unmet },
        'required extension cannot start',
      );
      throw new ServerStartupError(
        `required extension "${extension.name}" cannot start: ${unmet.join('; ')}`,
      );
    }
    skipped += 1;
    logger.warn(
      { extension: extension.name, unmet },
      'extension skipped: storage capabilities unmet',
    );
  }
  return skipped;
}

/**
 * Waits for `step` unless `released` aborts first. The race also consumes a
 * rejection that lands after the release, which nobody reads any more.
 */
async function untilReleased(
  step: Promise<void>,
  released: AbortSignal,
): Promise<void> {
  const abandoned = Promise.withResolvers<void>();
  const stop = () => abandoned.resolve();
  if (released.aborted) stop();
  else released.addEventListener('abort', stop, { once: true });
  try {
    await Promise.race([step, abandoned.promise]);
  } finally {
    released.removeEventListener('abort', stop);
  }
}

/** Wraps a startup failure once and emits the single failure line. */
function reportStartupFailure(
  error: unknown,
  logger: Logger,
): ServerStartupError {
  let failure: ServerStartupError;
  try {
    failure =
      error instanceof ServerStartupError
        ? error
        : new ServerStartupError(messageOf(error));
  } catch {
    failure = new ServerStartupError(messageOf(error));
  }
  try {
    logger.error(
      { code: failure.code, reason: failure.reason },
      'server process failed to start',
    );
  } catch {
    // Diagnostic getters must not replace the startup failure.
  }
  return failure;
}

type Fields = Record<string, unknown>;
type Level = 'debug' | 'info' | 'warn' | 'error';

/** Structural so these test doubles need no import from core. */
export interface TestLogger<Result = void> {
  debug(fields: Fields, message: string): Result;
  info(fields: Fields, message: string): Result;
  warn(fields: Fields, message: string): Result;
  error(fields: Fields, message: string): Result;
  child(bindings: Fields): TestLogger<Result>;
  setLevel(level: string): Result;
}

export type ThrowingLogger = TestLogger<never>;

export function silentLogger(): TestLogger {
  const logger: TestLogger = {
    debug: ignoreLogging,
    info: ignoreLogging,
    warn: ignoreLogging,
    error: ignoreLogging,
    child: () => logger,
    setLevel: ignoreLogging,
  };
  return logger;
}

interface RecordedLine {
  level: Level;
  fields: Fields;
  message: string;
}

/** Records raw calls, without JSON formatting or level filtering. */
export function recordingLogger(): {
  logger: TestLogger;
  lines: RecordedLine[];
} {
  const lines: RecordedLine[] = [];
  function create(bindings: Fields): TestLogger {
    const record =
      (level: Level) =>
      (fields: Fields, message: string): void => {
        lines.push({ level, fields: { ...bindings, ...fields }, message });
      };
    return {
      debug: record('debug'),
      info: record('info'),
      warn: record('warn'),
      error: record('error'),
      child: (extra) => create({ ...bindings, ...extra }),
      setLevel: ignoreLogging,
    };
  }
  return { logger: create({}), lines };
}

/** A fault in any logger method must not change framework control flow. */
export function throwingLogger(): ThrowingLogger {
  return {
    debug: failLogging,
    info: failLogging,
    warn: failLogging,
    error: failLogging,
    child: failLogging,
    setLevel: failLogging,
  };
}

function ignoreLogging(): void {}

function failLogging(): never {
  throw new Error('logger exploded');
}

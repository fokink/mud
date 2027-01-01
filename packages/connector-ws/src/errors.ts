/** Neither prototype inspection, message access nor coercion is safe on a thrown value. */
export function messageOf(error: unknown): string {
  try {
    const message: unknown = error instanceof Error ? error.message : error;
    return typeof message === 'string' ? message : String(message);
  } catch {
    return 'Unknown error';
  }
}

export function toError(error: unknown): Error {
  try {
    if (error instanceof Error && typeof error.message === 'string')
      return error;
  } catch {
    return new Error('Unknown error', { cause: error });
  }
  return new Error(messageOf(error), { cause: error });
}

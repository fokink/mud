const DEFAULT_PORTAL_PORT = 8080;

export function resolveUrl(): string {
  const explicit = process.env.GAME_SLICE_URL;
  if (explicit !== undefined && explicit.length > 0) {
    return explicit;
  }
  const raw = process.env.PORTAL_PORT;
  const port =
    raw === undefined || raw.length === 0 ? DEFAULT_PORTAL_PORT : Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `PORTAL_PORT must be an integer between 1 and 65535, got ${JSON.stringify(raw)}`,
    );
  }
  return `ws://127.0.0.1:${port}/`;
}

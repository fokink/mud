const defaults = { PORTAL_PORT: 8080, HEALTH_PORT: 8081 };

export function readPort(name: keyof typeof defaults): number {
  const raw = process.env[name];
  if (raw === undefined || raw.length === 0) {
    return defaults[name];
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(
      `${name} must be an integer between 1 and 65535, got ${JSON.stringify(raw)}`,
    );
  }
  return value;
}

const CITY_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** Normalizes a city key used for per-city Durable Object sharding. Returns null if invalid. */
export function normalizeCityId(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const value = raw.trim().toLowerCase();
  if (!value || value.length > 32 || !CITY_ID_RE.test(value)) return null;
  return value;
}

/** City selected for a request inside a city DO (set by the Worker edge). */
export function cityIdFromRequest(req: Request, fallback: string): string {
  return normalizeCityId(req.headers.get("x-tomato-city")) ?? normalizeCityId(fallback) ?? "default";
}

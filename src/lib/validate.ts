import { ApiError } from "./errors";

export type JsonObject = Record<string, unknown>;

export function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asObject(value: unknown, label = "Request body"): JsonObject {
  if (!isRecord(value)) throw new ApiError(400, "VALIDATION_ERROR", `${label} must be a JSON object`);
  return value;
}

export async function readJsonObject(req: Request): Promise<JsonObject> {
  let value: unknown;
  try {
    value = await req.json();
  } catch {
    throw new ApiError(400, "INVALID_JSON", "Request body must be valid JSON");
  }
  return asObject(value);
}

export function firstDefined(obj: JsonObject, keys: string[]): unknown {
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null) return obj[key];
  }
  return undefined;
}

export function firstKey(obj: JsonObject, keys: string[]): string | undefined {
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null) return key;
  }
  return undefined;
}

export interface StringOptions {
  required?: boolean;
  min?: number;
  max?: number;
  default?: string;
  pattern?: RegExp;
  field?: string;
}

export function readString(obj: JsonObject, keys: string[], options: StringOptions = {}): string | undefined {
  const field = options.field || keys[0];
  const raw = firstDefined(obj, keys);
  if (raw === undefined) {
    if (options.required) throw new ApiError(400, "VALIDATION_ERROR", `${field} is required`, { field });
    return options.default;
  }
  if (typeof raw !== "string") {
    throw new ApiError(400, "VALIDATION_ERROR", `${field} must be a string`, { field });
  }
  const value = raw.trim();
  const min = options.min ?? (options.required ? 1 : 0);
  if (value.length < min) throw new ApiError(400, "VALIDATION_ERROR", `${field} must be at least ${min} character(s)`, { field });
  if (options.max !== undefined && value.length > options.max) {
    throw new ApiError(400, "VALIDATION_ERROR", `${field} must be at most ${options.max} characters`, { field });
  }
  if (options.pattern && !options.pattern.test(value)) {
    throw new ApiError(400, "VALIDATION_ERROR", `${field} has an invalid format`, { field });
  }
  return value;
}

export interface NumberOptions {
  required?: boolean;
  min?: number;
  max?: number;
  integer?: boolean;
  default?: number;
  field?: string;
}

export function readNumber(obj: JsonObject, keys: string[], options: NumberOptions = {}): number | undefined {
  const field = options.field || keys[0];
  const raw = firstDefined(obj, keys);
  if (raw === undefined) {
    if (options.required) throw new ApiError(400, "VALIDATION_ERROR", `${field} is required`, { field });
    return options.default;
  }
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new ApiError(400, "VALIDATION_ERROR", `${field} must be a finite number`, { field });
  }
  if (options.integer && !Number.isInteger(raw)) {
    throw new ApiError(400, "VALIDATION_ERROR", `${field} must be an integer`, { field });
  }
  if (options.min !== undefined && raw < options.min) {
    throw new ApiError(400, "VALIDATION_ERROR", `${field} must be at least ${options.min}`, { field });
  }
  if (options.max !== undefined && raw > options.max) {
    throw new ApiError(400, "VALIDATION_ERROR", `${field} must be at most ${options.max}`, { field });
  }
  return raw;
}

export function readLatLngObject(value: unknown, label: string, required = true): { lat: number; lng: number } | undefined {
  if (value === undefined || value === null) {
    if (required) throw new ApiError(400, "VALIDATION_ERROR", `${label} is required`, { field: label });
    return undefined;
  }
  if (!isRecord(value)) throw new ApiError(400, "VALIDATION_ERROR", `${label} must be an object with lat and lng`, { field: label });
  const lat = firstDefined(value, ["lat", "latitude"]);
  const lng = firstDefined(value, ["lng", "lon", "longitude"]);
  if (typeof lat !== "number" || !Number.isFinite(lat) || lat < -90 || lat > 90) {
    throw new ApiError(400, "VALIDATION_ERROR", `${label}.lat must be a number between -90 and 90`, { field: `${label}.lat` });
  }
  if (typeof lng !== "number" || !Number.isFinite(lng) || lng < -180 || lng > 180) {
    throw new ApiError(400, "VALIDATION_ERROR", `${label}.lng must be a number between -180 and 180`, { field: `${label}.lng` });
  }
  return { lat, lng };
}

export function requireLatLng(lat: number | undefined, lng: number | undefined, label: string): { lat: number; lng: number } {
  if (lat === undefined || lng === undefined) {
    throw new ApiError(400, "VALIDATION_ERROR", `${label} requires both lat and lng`, { field: label });
  }
  if (lat < -90 || lat > 90) throw new ApiError(400, "VALIDATION_ERROR", `${label}.lat must be between -90 and 90`, { field: label });
  if (lng < -180 || lng > 180) throw new ApiError(400, "VALIDATION_ERROR", `${label}.lng must be between -180 and 180`, { field: label });
  return { lat, lng };
}

export function readStringArray(obj: JsonObject, keys: string[], options: { max?: number; field?: string } = {}): string[] | undefined {
  const field = options.field || keys[0];
  const raw = firstDefined(obj, keys);
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.some((v) => typeof v !== "string")) {
    throw new ApiError(400, "VALIDATION_ERROR", `${field} must be an array of strings`, { field });
  }
  const max = options.max ?? 200;
  if (raw.length === 0 || raw.length > max) {
    throw new ApiError(400, "VALIDATION_ERROR", `${field} must contain between 1 and ${max} items`, { field });
  }
  return raw as string[];
}

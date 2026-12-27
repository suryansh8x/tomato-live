import { base64UrlToBytes, bytesToBase64Url, utf8 } from "./bytes";
import { ApiError } from "./errors";

export type Role = "customer" | "restaurant" | "rider" | "admin";
export const ROLES: Role[] = ["customer", "restaurant", "rider", "admin"];

export interface Claims {
  sub: string;
  role: Role;
  name?: string;
  typ?: "access" | "admin";
  iat: number;
  exp: number;
}

const encoder = new TextEncoder();
const keyCache = new Map<string, Promise<CryptoKey>>();

function hmacKey(secret: string): Promise<CryptoKey> {
  let key = keyCache.get(secret);
  if (!key) {
    key = crypto.subtle.importKey("raw", utf8(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
    keyCache.set(secret, key);
  }
  return key;
}

export async function signJwt(
  claims: Omit<Claims, "iat" | "exp">,
  secret: string,
  ttlSeconds = 7 * 24 * 60 * 60,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "HS256", typ: "JWT" };
  const payload: Claims = { ...claims, iat: now, exp: now + ttlSeconds };
  const head = bytesToBase64Url(encoder.encode(JSON.stringify(header)));
  const body = bytesToBase64Url(encoder.encode(JSON.stringify(payload)));
  const data = `${head}.${body}`;
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), utf8(data));
  return `${data}.${bytesToBase64Url(new Uint8Array(sig))}`;
}

export async function verifyJwt(token: string, secret: string): Promise<Claims> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new ApiError(401, "UNAUTHORIZED", "Malformed bearer token");
  const [head, body, sig] = parts;
  const headerBytes = base64UrlToBytes(head);
  const sigBytes = base64UrlToBytes(sig);
  if (!headerBytes || !sigBytes) throw new ApiError(401, "UNAUTHORIZED", "Malformed bearer token");
  let header: { alg?: string; typ?: string };
  try {
    header = JSON.parse(new TextDecoder().decode(headerBytes));
  } catch {
    throw new ApiError(401, "UNAUTHORIZED", "Malformed token header");
  }
  if (header.alg !== "HS256") throw new ApiError(401, "UNAUTHORIZED", "Unsupported token algorithm");
  const valid = await crypto.subtle.verify("HMAC", await hmacKey(secret), sigBytes, utf8(`${head}.${body}`));
  if (!valid) throw new ApiError(401, "UNAUTHORIZED", "Invalid token signature");
  const payloadBytes = base64UrlToBytes(body);
  if (!payloadBytes) throw new ApiError(401, "UNAUTHORIZED", "Malformed token payload");
  let claims: Claims;
  try {
    claims = JSON.parse(new TextDecoder().decode(payloadBytes));
  } catch {
    throw new ApiError(401, "UNAUTHORIZED", "Malformed token payload");
  }
  const now = Math.floor(Date.now() / 1000);
  if (!claims || typeof claims.sub !== "string" || typeof claims.exp !== "number" || claims.exp <= now) {
    throw new ApiError(401, "TOKEN_EXPIRED", "Token is expired or missing claims");
  }
  if (!ROLES.includes(claims.role)) throw new ApiError(401, "UNAUTHORIZED", "Token has an unknown role");
  return claims;
}

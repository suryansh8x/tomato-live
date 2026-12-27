import { hmacSha256VerifyHex } from "./bytes";
import { ApiError } from "./errors";

export interface ParsedSignature {
  timestamp: number;
  signatures: string[];
}

export function parseSignatureHeader(header: string | null): ParsedSignature {
  if (!header || !header.trim()) throw new ApiError(401, "INVALID_SIGNATURE", "Missing X-Signature header");
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key === "t") {
      if (!/^\d{1,12}$/.test(value)) throw new ApiError(401, "INVALID_SIGNATURE", "Malformed signature timestamp");
      timestamp = Number(value);
    } else if (key === "v1") {
      if (/^[0-9a-fA-F]{64}$/.test(value)) signatures.push(value.toLowerCase());
    }
  }
  if (timestamp === null || signatures.length === 0) {
    throw new ApiError(401, "INVALID_SIGNATURE", "X-Signature must contain t=<unix seconds> and v1=<hex hmac>");
  }
  return { timestamp, signatures };
}

/**
 * Verifies X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>.
 * Rejects malformed, forged and stale signatures; timestamp check limits replay windows.
 */
export async function verifyWebhookSignature(args: {
  secret: string;
  header: string | null;
  rawBody: string;
  nowSeconds?: number;
  toleranceSeconds?: number;
}): Promise<void> {
  const parsed = parseSignatureHeader(args.header);
  const now = args.nowSeconds ?? Math.floor(Date.now() / 1000);
  const tolerance = args.toleranceSeconds ?? 300;
  if (Math.abs(now - parsed.timestamp) > tolerance) {
    throw new ApiError(401, "INVALID_SIGNATURE", `Signature timestamp is outside the ${tolerance}s tolerance`);
  }
  const message = `${parsed.timestamp}.${args.rawBody}`;
  for (const signature of parsed.signatures) {
    if (await hmacSha256VerifyHex(args.secret, message, signature)) return;
  }
  throw new ApiError(401, "INVALID_SIGNATURE", "Signature verification failed");
}

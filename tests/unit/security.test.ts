import { describe, expect, it } from "vitest";
import { hmacSha256Hex } from "../../src/lib/bytes";
import { signJwt, verifyJwt } from "../../src/lib/jwt";
import { parseSignatureHeader, verifyWebhookSignature } from "../../src/lib/webhook";
import { ApiError } from "../../src/lib/errors";

const SECRET = "unit-test-secret";

function signedHeader(secret: string, timestamp: number, rawBody: string) {
  // compute synchronously via node:crypto only inside this unit test helper
  return hmacSha256Hex(secret, `${timestamp}.${rawBody}`).then((sig) => `t=${timestamp},v1=${sig}`);
}

describe("JWT auth", () => {
  it("signs and verifies HS256 tokens with role and subject", async () => {
    const token = await signJwt({ sub: "rdr_1", role: "rider", name: "Rider 1" }, SECRET);
    const claims = await verifyJwt(token, SECRET);
    expect(claims.sub).toBe("rdr_1");
    expect(claims.role).toBe("rider");
    expect(claims.exp).toBeGreaterThan(claims.iat);
  });

  it("rejects tampered payloads, wrong secrets, expired tokens and malformed tokens", async () => {
    const token = await signJwt({ sub: "cust_1", role: "customer" }, SECRET);
    const [head, , sig] = token.split(".");
    const forgedBody = Buffer.from(JSON.stringify({ sub: "cust_2", role: "admin", iat: 1, exp: 9999999999 })).toString("base64url");
    await expect(verifyJwt(`${head}.${forgedBody}.${sig}`, SECRET)).rejects.toMatchObject({ status: 401 });
    await expect(verifyJwt(token, "other-secret")).rejects.toMatchObject({ status: 401 });
    const expired = await signJwt({ sub: "cust_1", role: "customer" }, SECRET, -10);
    await expect(verifyJwt(expired, SECRET)).rejects.toMatchObject({ code: "TOKEN_EXPIRED" });
    await expect(verifyJwt("not.a.jwt", SECRET)).rejects.toBeInstanceOf(ApiError);
    await expect(verifyJwt("abc", SECRET)).rejects.toBeInstanceOf(ApiError);
  });
});

describe("payment webhook signatures", () => {
  const raw = JSON.stringify({ id: "evt_1", type: "payment.succeeded", data: { order_id: "ord_1", amount: 10 } });

  it("parses t and multiple v1 signatures", () => {
    const parsed = parseSignatureHeader(`t=1800000000, v1=${"a".repeat(64)}, v1=${"b".repeat(64)}`);
    expect(parsed.timestamp).toBe(1800000000);
    expect(parsed.signatures).toEqual(["a".repeat(64), "b".repeat(64)]);
  });

  it("accepts a valid current signature", async () => {
    const t = 1800000000;
    const header = await signedHeader(SECRET, t, raw);
    await expect(verifyWebhookSignature({ secret: SECRET, header, rawBody: raw, nowSeconds: t + 5, toleranceSeconds: 300 })).resolves.toBeUndefined();
  });

  it("rejects forged, modified, stale and malformed signatures", async () => {
    const t = 1800000000;
    const header = await signedHeader("wrong-secret", t, raw);
    await expect(verifyWebhookSignature({ secret: SECRET, header, rawBody: raw, nowSeconds: t })).rejects.toMatchObject({ code: "INVALID_SIGNATURE" });
    const good = await signedHeader(SECRET, t, raw);
    await expect(verifyWebhookSignature({ secret: SECRET, header: good, rawBody: raw + " ", nowSeconds: t })).rejects.toMatchObject({ code: "INVALID_SIGNATURE" });
    await expect(verifyWebhookSignature({ secret: SECRET, header: good, rawBody: raw, nowSeconds: t + 301, toleranceSeconds: 300 })).rejects.toMatchObject({ code: "INVALID_SIGNATURE" });
    await expect(verifyWebhookSignature({ secret: SECRET, header: null, rawBody: raw, nowSeconds: t })).rejects.toMatchObject({ code: "INVALID_SIGNATURE" });
    await expect(verifyWebhookSignature({ secret: SECRET, header: `t=${t},v1=xyz`, rawBody: raw, nowSeconds: t })).rejects.toMatchObject({ code: "INVALID_SIGNATURE" });
    await expect(verifyWebhookSignature({ secret: SECRET, header: `t=abc,v1=${"a".repeat(64)}`, rawBody: raw, nowSeconds: t })).rejects.toMatchObject({ code: "INVALID_SIGNATURE" });
  });
});

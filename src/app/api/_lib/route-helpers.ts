import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
} satisfies Record<string, string>;

/**
 * Returns a JSON NextResponse with Cache-Control: no-store.
 */
export function jsonNoStore(body: unknown, status: number = 200): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: NO_STORE_HEADERS,
  });
}

/**
 * Performs a constant-time comparison of a Bearer token against an expected secret.
 */
export function isAuthorizedBearer(
  request: Request,
  expectedSecret: string,
): boolean {
  if (expectedSecret.length === 0) {
    return false;
  }

  const header = request.headers.get("authorization");
  if (!header) {
    return false;
  }

  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  const providedToken = match?.[1];
  if (!providedToken) {
    return false;
  }

  const providedDigest = createHash("sha256")
    .update(providedToken, "utf8")
    .digest();
  const expectedDigest = createHash("sha256")
    .update(expectedSecret, "utf8")
    .digest();

  return timingSafeEqual(providedDigest, expectedDigest);
}

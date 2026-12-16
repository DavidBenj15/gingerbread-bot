import type { AeFetchResult } from "./types";

const FETCH_TIMEOUT_MS = 15_000;

const AE_REQUEST_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept:
    "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "Cache-Control": "no-cache",
  Pragma: "no-cache",
} satisfies Record<string, string>;

/**
 * Fetches an Aerie product page HTML with browser-like headers and a 15s timeout.
 */
export async function fetchAeProductHtml(url: string): Promise<AeFetchResult> {
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: AE_REQUEST_HEADERS,
      cache: "no-store",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (response.status === 403 || response.status === 429) {
      return {
        kind: "rate_limited",
        status: response.status,
        reason: `AE returned HTTP ${response.status}`,
      };
    }

    if (!response.ok) {
      return {
        kind: "error",
        status: response.status,
        reason: `AE returned HTTP ${response.status}`,
      };
    }

    const html = await response.text();
    return {
      kind: "html",
      status: response.status,
      html,
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      kind: "error",
      reason: `AE fetch failed: ${reason}`,
    };
  }
}

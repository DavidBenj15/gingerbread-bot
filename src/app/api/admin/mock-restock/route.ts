import { z } from "zod";
import { loadAdminSecret, loadConfig } from "@/lib/config";
import { getDbClient } from "@/lib/db";
import { createGmailSender } from "@/lib/mailer";
import { runMonitorTick } from "@/lib/monitor-service";
import { isAuthorizedBearer, jsonNoStore } from "../../_lib/route-helpers";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const mockRestockBodySchema = z.object({
  sizes: z.array(z.string().trim().min(1)).min(1).optional(),
});

function buildSyntheticInStockHtml(params: {
  productId: string;
  targetSizes: readonly string[];
  inStockLowerSizes: ReadonlySet<string>;
}): string {
  const skuEntries = params.targetSizes.map((sizeName, index) => {
    const skuId = `mock-sku-${index + 1}`;
    const level = params.inStockLowerSizes.has(sizeName.trim().toLowerCase())
      ? 0
      : 2;
    return { skuId, sizeName, level };
  });

  const payload = {
    data: {
      id: params.productId,
      type: "pdp",
    },
    included: [
      {
        id: params.productId,
        type: "product",
        attributes: {
          hasInventory: true,
        },
        relationships: {
          skus: {
            data: skuEntries.map((entry) => ({
              id: entry.skuId,
              type: "sku",
            })),
          },
        },
      },
      ...skuEntries.map((entry) => ({
        id: entry.skuId,
        type: "sku",
        attributes: {
          sizeName: entry.sizeName,
        },
        relationships: {
          inventory: {
            data: {
              id: entry.skuId,
              type: "sku-inventory",
            },
          },
        },
      })),
      ...skuEntries.map((entry) => ({
        id: entry.skuId,
        type: "sku-inventory",
        attributes: {
          level: entry.level,
        },
      })),
    ],
  };

  return `<!DOCTYPE html><html><body><script type="fastboot/shoebox" id="shoebox-pdp">${JSON.stringify(payload)}</script></body></html>`;
}

export async function POST(request: Request) {
  let adminSecret: string;
  try {
    adminSecret = loadAdminSecret();
  } catch (err) {
    console.error("[api/admin/mock-restock] ADMIN_SECRET is not configured", err);
    return jsonNoStore({ error: "Server misconfigured" }, 500);
  }

  if (!isAuthorizedBearer(request, adminSecret)) {
    return jsonNoStore({ error: "Unauthorized" }, 401);
  }

  let rawJson: unknown = {};
  try {
    const rawBody = await request.text();
    if (rawBody.trim().length > 0) {
      rawJson = JSON.parse(rawBody);
    }
  } catch {
    return jsonNoStore({ error: "Invalid JSON body" }, 400);
  }

  const parsedBody = mockRestockBodySchema.safeParse(rawJson);
  if (!parsedBody.success) {
    return jsonNoStore(
      {
        error: "Invalid request payload",
        issues: parsedBody.error.issues,
      },
      400,
    );
  }

  try {
    const config = loadConfig();
    const configuredLower = new Set(
      config.targetSizes.map((size) => size.trim().toLowerCase()),
    );

    const requestedSizes = parsedBody.data.sizes ?? [...config.targetSizes];
    const inStockLowerSizes = new Set<string>();

    for (const size of requestedSizes) {
      const lower = size.trim().toLowerCase();
      if (!configuredLower.has(lower)) {
        return jsonNoStore(
          {
            error: `Size "${size}" is not in configured TARGET_SIZES (${config.targetSizes.join(", ")})`,
          },
          400,
        );
      }
      inStockLowerSizes.add(lower);
    }

    const syntheticHtml = buildSyntheticInStockHtml({
      productId: config.aeProductId,
      targetSizes: config.targetSizes,
      inStockLowerSizes,
    });

    const db = getDbClient(config.tursoDatabaseUrl, config.tursoAuthToken);
    const sendEmail = createGmailSender(
      config.gmailUser,
      config.gmailAppPassword,
    );

    const result = await runMonitorTick({
      db,
      config,
      fetchProduct: async () => ({
        kind: "html",
        status: 200,
        html: syntheticHtml,
      }),
      sendEmail,
      nowMs: Date.now(),
    });

    return jsonNoStore(result, 200);
  } catch (err) {
    console.error("[api/admin/mock-restock] failed", err);
    return jsonNoStore({ error: "Mock restock failed" }, 500);
  }
}

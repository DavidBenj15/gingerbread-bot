import { z } from "zod";
import type { AeParseResult, CheckedSku } from "./types";

const SCRIPT_TAG_REGEX = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;

const BLOCK_PATTERNS: readonly RegExp[] = [
  /access\s+denied/i,
  /reference\s*#/i,
  /you\s+don['’]t\s+have\s+permission\s+to\s+access/i,
  /errors\.edgesuite\.net/i,
  /akamai.*(block|denied)|(block|denied).*akamai/i,
  /pardon\s+our\s+interruption/i,
];

const pdpEnvelopeSchema = z.object({
  data: z.object({
    type: z.literal("pdp"),
    id: z.string(),
  }),
  included: z.array(z.unknown()),
});

const resourceBaseSchema = z.object({
  type: z.string(),
  id: z.string(),
});

const productResourceSchema = z.object({
  type: z.literal("product"),
  id: z.string(),
  attributes: z
    .object({
      hasInventory: z.boolean().optional(),
    })
    .optional(),
  relationships: z.object({
    skus: z.object({
      data: z.array(
        z.object({
          id: z.string(),
          type: z.literal("sku"),
        }),
      ),
    }),
  }),
});

const skuResourceSchema = z.object({
  type: z.literal("sku"),
  id: z.string(),
  attributes: z.object({
    sizeName: z.string(),
  }),
  relationships: z
    .object({
      inventory: z
        .object({
          data: z
            .object({
              id: z.string(),
              type: z.literal("sku-inventory"),
            })
            .nullable()
            .optional(),
        })
        .optional(),
    })
    .optional(),
});

const skuInventoryResourceSchema = z.object({
  type: z.literal("sku-inventory"),
  id: z.string(),
  attributes: z.object({
    level: z.number(),
  }),
});

type PdpEnvelope = z.infer<typeof pdpEnvelopeSchema>;
type SkuResource = z.infer<typeof skuResourceSchema>;
type SkuInventoryResource = z.infer<typeof skuInventoryResourceSchema>;

function detectBlockReason(html: string): string | null {
  for (const pattern of BLOCK_PATTERNS) {
    if (pattern.test(html)) {
      return `AE response blocked (${pattern.source})`;
    }
  }
  return null;
}

function findPdpPayload(html: string, productId: string): PdpEnvelope | null {
  SCRIPT_TAG_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SCRIPT_TAG_REGEX.exec(html)) !== null) {
    const rawBody = match[1]?.trim();
    if (!rawBody) continue;

    let decoded: unknown;
    try {
      decoded = JSON.parse(rawBody);
    } catch {
      continue;
    }

    const candidate = pdpEnvelopeSchema.safeParse(decoded);
    if (candidate.success && candidate.data.data.id === productId) {
      return candidate.data;
    }
  }
  return null;
}

/**
 * Parses an Aerie PDP HTML document and extracts stock availability for the requested sizes.
 */
export function parseAeProductPage(
  html: string,
  productId: string,
  targetSizes: readonly string[],
): AeParseResult {
  const payload = findPdpPayload(html, productId);
  if (!payload) {
    const blockReason = detectBlockReason(html);
    if (blockReason) {
      return { kind: "blocked", reason: blockReason };
    }
    return {
      kind: "parse_error",
      reason: `Could not locate FastBoot PDP JSON for product ${productId}`,
    };
  }

  let rawProduct: unknown = undefined;
  const rawSkus = new Map<string, unknown>();
  const rawInventories = new Map<string, unknown>();

  for (const entry of payload.included) {
    const base = resourceBaseSchema.safeParse(entry);
    if (!base.success) continue;
    const { type, id } = base.data;
    if (type === "product" && id === productId) {
      rawProduct = entry;
    } else if (type === "sku") {
      rawSkus.set(id, entry);
    } else if (type === "sku-inventory") {
      rawInventories.set(id, entry);
    }
  }

  if (rawProduct === undefined) {
    return {
      kind: "parse_error",
      reason: `Product ${productId} missing from PDP included resources`,
    };
  }

  const parsedProduct = productResourceSchema.safeParse(rawProduct);
  if (!parsedProduct.success) {
    return {
      kind: "parse_error",
      reason: `Invalid product resource for ${productId}: ${parsedProduct.error.message}`,
    };
  }

  const skuRefs = parsedProduct.data.relationships.skus.data;
  if (skuRefs.length === 0) {
    return {
      kind: "parse_error",
      reason: `Product ${productId} contains no SKU relationships`,
    };
  }

  const normalizedTargets = new Set(
    targetSizes.map((size) => size.trim().toLowerCase()).filter((s) => s.length > 0),
  );

  const checkedSizes: CheckedSku[] = [];
  const inStockSizes: string[] = [];
  const seenInStock = new Set<string>();

  for (const skuRef of skuRefs) {
    const rawSku = rawSkus.get(skuRef.id);
    if (rawSku === undefined) {
      return {
        kind: "parse_error",
        reason: `Missing SKU ${skuRef.id} in PDP included resources`,
      };
    }

    const parsedSku: z.SafeParseReturnType<unknown, SkuResource> =
      skuResourceSchema.safeParse(rawSku);
    if (!parsedSku.success) {
      return {
        kind: "parse_error",
        reason: `Invalid SKU ${skuRef.id}: ${parsedSku.error.message}`,
      };
    }

    const sku = parsedSku.data;
    const inventoryId = sku.relationships?.inventory?.data?.id ?? sku.id;
    const rawInv = rawInventories.get(inventoryId);
    if (rawInv === undefined) {
      return {
        kind: "parse_error",
        reason: `Missing sku-inventory ${inventoryId} for SKU ${sku.id}`,
      };
    }

    const parsedInv: z.SafeParseReturnType<unknown, SkuInventoryResource> =
      skuInventoryResourceSchema.safeParse(rawInv);
    if (!parsedInv.success) {
      return {
        kind: "parse_error",
        reason: `Invalid sku-inventory ${inventoryId}: ${parsedInv.error.message}`,
      };
    }

    const sizeName = sku.attributes.sizeName.trim();
    if (!normalizedTargets.has(sizeName.toLowerCase())) {
      continue;
    }

    const level = parsedInv.data.attributes.level;
    const available = level === 0 || level === 1;
    checkedSizes.push({
      skuId: sku.id,
      sizeName,
      level,
      available,
    });

    if (available && !seenInStock.has(sizeName)) {
      seenInStock.add(sizeName);
      inStockSizes.push(sizeName);
    }
  }

  const matchedLower = new Set(
    checkedSizes.map((sku) => sku.sizeName.toLowerCase()),
  );
  const missingTargets = targetSizes.filter(
    (size) => !matchedLower.has(size.trim().toLowerCase()),
  );
  if (missingTargets.length > 0) {
    return {
      kind: "parse_error",
      reason: `Target size(s) [${missingTargets.join(", ")}] did not match any SKU on product ${productId}`,
    };
  }

  const hasInventory =
    parsedProduct.data.attributes?.hasInventory ?? inStockSizes.length > 0;

  return {
    kind: "ok",
    inStockSizes,
    checkedSizes,
    hasInventory,
  };
}

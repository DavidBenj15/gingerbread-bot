import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAeProductPage } from "@/lib/ae-parser";

function readFixture(filename: string): string {
  return readFileSync(path.join(__dirname, "fixtures", filename), "utf8");
}

describe("parseAeProductPage", () => {
  it("reports all target sizes out of stock on the real Twine fixture", () => {
    const html = readFixture("ae-twine-oos.html");
    const result = parseAeProductPage(html, "0496_1770_201", ["S", "S Short"]);

    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;

    expect(result.hasInventory).toBe(false);
    expect(result.inStockSizes).toEqual([]);
    expect(result.checkedSizes).toHaveLength(2);
    expect(result.checkedSizes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sizeName: "S", level: 2, available: false }),
        expect.objectContaining({
          sizeName: "S Short",
          level: 2,
          available: false,
        }),
      ]),
    );
  });

  it("detects XXS in stock and keeps non-matching target sizes out of stock on the Black fixture", () => {
    const html = readFixture("ae-black-xxs-instock.html");

    const xxsResult = parseAeProductPage(html, "0496_1770_073", ["  xxs ", "XXS"]);
    expect(xxsResult.kind).toBe("ok");
    if (xxsResult.kind === "ok") {
      expect(xxsResult.hasInventory).toBe(true);
      expect(xxsResult.inStockSizes).toEqual(["XXS"]);
      expect(xxsResult.checkedSizes).toEqual([
        {
          skuId: "0042730580",
          sizeName: "XXS",
          level: 0,
          available: true,
        },
      ]);
    }

    const sResult = parseAeProductPage(html, "0496_1770_073", ["S", "S Short"]);
    expect(sResult.kind).toBe("ok");
    if (sResult.kind === "ok") {
      expect(sResult.hasInventory).toBe(true);
      expect(sResult.inStockSizes).toEqual([]);
    }
  });

  it("treats inventory level 1 as available and falls back to sku.id when inventory relationship is omitted", () => {
    const payload = {
      data: { id: "0496_1770_201", type: "pdp" },
      included: [
        {
          id: "0496_1770_201",
          type: "product",
          relationships: {
            skus: {
              data: [
                { id: "sku-s", type: "sku" },
                { id: "sku-m", type: "sku" },
              ],
            },
          },
        },
        {
          id: "sku-s",
          type: "sku",
          attributes: { sizeName: "S" },
        },
        {
          id: "sku-m",
          type: "sku",
          attributes: { sizeName: "M" },
        },
        {
          id: "sku-s",
          type: "sku-inventory",
          attributes: { level: 1 },
        },
        {
          id: "sku-m",
          type: "sku-inventory",
          attributes: { level: 3 },
        },
      ],
    };

    const html = `
      <script>window.__boot = true;</script>
      <script type="application/json">{"data":{"type":"cart","id":"1"}}</script>
      <script type="fastboot/shoebox" id="shoebox-pdp">${JSON.stringify(payload)}</script>
    `;

    const result = parseAeProductPage(html, "0496_1770_201", ["S", "M"]);
    expect(result).toEqual({
      kind: "ok",
      inStockSizes: ["S"],
      checkedSizes: [
        { skuId: "sku-s", sizeName: "S", level: 1, available: true },
        { skuId: "sku-m", sizeName: "M", level: 3, available: false },
      ],
      hasInventory: true,
    });
  });

  it("returns parse_error when any configured target size fails to match a SKU to guard against typos", () => {
    const html = readFixture("ae-twine-oos.html");
    const totalMiss = parseAeProductPage(html, "0496_1770_201", ["Small Typo"]);
    expect(totalMiss.kind).toBe("parse_error");

    const partialMiss = parseAeProductPage(html, "0496_1770_201", [
      "S",
      "S-Short",
    ]);
    expect(partialMiss.kind).toBe("parse_error");
  });

  it("detects Akamai block pages as blocked", () => {
    const accessDeniedHtml = `
      <html><head><title>Access Denied</title></head>
      <body>You don't have permission to access this resource.
      <p>Reference #18.2a3b4c5d.1700000000.12345</p></body></html>
    `;
    expect(
      parseAeProductPage(accessDeniedHtml, "0496_1770_201", ["S"]).kind,
    ).toBe("blocked");

    const akamaiBlockHtml = "<html><body>Akamai block triggered</body></html>";
    expect(
      parseAeProductPage(akamaiBlockHtml, "0496_1770_201", ["S"]).kind,
    ).toBe("blocked");
  });

  it("returns parse_error when PDP JSON is missing or belongs to a different product", () => {
    const noPdpHtml = "<html><body><h1>Temporary glitch</h1></body></html>";
    expect(parseAeProductPage(noPdpHtml, "0496_1770_201", ["S"]).kind).toBe(
      "parse_error",
    );

    const wrongProductHtml = readFixture("ae-black-xxs-instock.html");
    expect(
      parseAeProductPage(wrongProductHtml, "0496_1770_201", ["S"]).kind,
    ).toBe("parse_error");
  });
});

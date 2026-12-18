import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Client } from "@libsql/client";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { GET as getChecksRoute } from "@/app/api/checks/route";
import { POST as postCronCheckRoute } from "@/app/api/cron/check/route";
import { POST as postMockRestockRoute } from "@/app/api/admin/mock-restock/route";
import { POST as postResetRoute } from "@/app/api/admin/reset/route";
import { GET as getStatusRoute } from "@/app/api/status/route";
import { loadConfig } from "@/lib/config";
import {
  claimLease,
  createDbClient,
  ensureSchema,
  getCheckLogsPage,
  getStatusSnapshot,
  readMonitorState,
  resetMonitorState,
} from "@/lib/db";
import type { EmailMessage, EmailSendResult, EmailSender } from "@/lib/mailer";
import { runMonitorTick } from "@/lib/monitor-service";
import type { AeFetchResult, AppConfig } from "@/lib/types";

function readFixture(filename: string): string {
  return readFileSync(path.join(__dirname, "fixtures", filename), "utf8");
}

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const base = loadConfig({
    NODE_ENV: "test",
    AE_PRODUCT_URL:
      "https://www.ae.com/us/en/p/aerie/pajamas/aerie-real-soft-piping-pj-pant/0496_1770_201",
    AE_PRODUCT_ID: "0496_1770_201",
    TARGET_SIZES: "S,S Short",
    CHECK_INTERVAL_SECONDS: "300",
    ALERT_EMAILS: "r1@example.com,r2@example.com",
    ADMIN_EMAIL: "admin@example.com",
    OUTAGE_ALERT_HOURS: "2",
    MAX_NOTIFY_RETRIES: "3",
    CRON_SECRET: "cron-secret",
    ADMIN_SECRET: "admin-secret",
    TURSO_DATABASE_URL: ":memory:",
    GMAIL_USER: "bot@gmail.com",
    GMAIL_APP_PASSWORD: "app-password",
  });
  return { ...base, ...overrides };
}

function createRecordingMailer(
  responder: (msg: EmailMessage) => EmailSendResult = () => ({
    kind: "sent",
    messageId: "msg-1",
  }),
): { sent: EmailMessage[]; sendEmail: EmailSender } {
  const sent: EmailMessage[] = [];
  const sendEmail: EmailSender = async (message) => {
    sent.push(message);
    return responder(message);
  };
  return { sent, sendEmail };
}

const openClients: Client[] = [];
const tempDirs: string[] = [];

function createTestDb(): Client {
  const client = createDbClient(":memory:");
  openClients.push(client);
  return client;
}

afterEach(() => {
  while (openClients.length > 0) {
    const client = openClients.pop();
    client?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("monitor-service with real libsql DB", () => {
  it("records out_of_stock checks without sending emails and computes nextCheckAt", async () => {
    const db = createTestDb();
    const config = makeConfig();
    const oosHtml = readFixture("ae-twine-oos.html");
    const mailer = createRecordingMailer();

    const tickTime = 1_700_000_000_000;
    const result = await runMonitorTick({
      db,
      config,
      fetchProduct: async () => ({ kind: "html", status: 200, html: oosHtml }),
      sendEmail: mailer.sendEmail,
      nowMs: tickTime,
    });

    expect(result).toMatchObject({
      kind: "checked",
      outcome: "out_of_stock",
      status: "monitoring",
      notificationState: "not_needed",
      matchedSizes: [],
    });
    expect(mailer.sent).toHaveLength(0);

    const snapshot = await getStatusSnapshot(
      db,
      {
        targetSizes: config.targetSizes,
        checkIntervalSeconds: config.checkIntervalSeconds,
      },
      tickTime + 5_000,
    );
    expect(snapshot.available).toBe(false);
    expect(snapshot.lastCheckedAt).toBe(tickTime);
    expect(snapshot.nextCheckAt).toBe(tickTime + 300_000);
    expect(snapshot.consecutiveFailures).toBe(0);
    expect(snapshot.latestCheck?.color).toBe("gray");
    expect(snapshot.latestCheck?.outcome).toBe("out_of_stock");
  });

  it("emails both alert recipients plus distinct adminEmail on restock, then skips subsequent polls", async () => {
    const db = createTestDb();
    const config = makeConfig({
      aeProductId: "0496_1770_073",
      targetSizes: ["XXS"],
    });
    const instockHtml = readFixture("ae-black-xxs-instock.html");
    const mailer = createRecordingMailer();

    let fetchCount = 0;
    const fetchProduct = async (): Promise<AeFetchResult> => {
      fetchCount += 1;
      return { kind: "html", status: 200, html: instockHtml };
    };

    const t1 = 1_700_000_100_000;
    const first = await runMonitorTick({
      db,
      config,
      fetchProduct,
      sendEmail: mailer.sendEmail,
      nowMs: t1,
    });

    expect(first).toMatchObject({
      kind: "checked",
      outcome: "in_stock",
      status: "completed",
      notificationState: "sent",
      matchedSizes: ["XXS"],
    });
    expect(fetchCount).toBe(1);
    expect(mailer.sent.map((m) => m.to)).toEqual([
      "r1@example.com",
      "r2@example.com",
      "admin@example.com",
    ]);
    for (const msg of mailer.sent) {
      expect(msg.text).toContain(config.aeProductUrl);
      expect(msg.text).toContain("XXS");
    }

    const state = await readMonitorState(db);
    expect(state.status).toBe("completed");
    expect(state.restockedAt).toBe(t1);
    expect(state.restockedSizes).toEqual(["XXS"]);
    expect(state.recipient1SentAt).toBe(t1);
    expect(state.recipient2SentAt).toBe(t1);

    const snapshot = await getStatusSnapshot(
      db,
      {
        targetSizes: config.targetSizes,
        checkIntervalSeconds: config.checkIntervalSeconds,
      },
      t1 + 10_000,
    );
    expect(snapshot.available).toBe(true);
    expect(snapshot.nextCheckAt).toBeNull();
    expect(snapshot.latestCheck?.color).toBe("green");

    const second = await runMonitorTick({
      db,
      config,
      fetchProduct,
      sendEmail: mailer.sendEmail,
      nowMs: t1 + 60_000,
    });
    expect(second).toEqual({ kind: "skipped", reason: "completed" });
    expect(fetchCount).toBe(1);
    expect(mailer.sent).toHaveLength(3);
  });

  it("does not dual-write adminEmail when adminEmail matches one of alertEmails case-insensitively", async () => {
    const db = createTestDb();
    const baseConfig = loadConfig({
      NODE_ENV: "test",
      AE_PRODUCT_URL:
        "https://www.ae.com/us/en/p/aerie/pajamas/aerie-real-soft-piping-pj-pant/0496_1770_201",
      AE_PRODUCT_ID: "0496_1770_073",
      TARGET_SIZES: "XXS",
      ALERT_EMAILS: "r1@example.com,r2@example.com",
      ADMIN_EMAIL: "R1@EXAMPLE.COM",
      CRON_SECRET: "cron-secret",
      ADMIN_SECRET: "admin-secret",
      TURSO_DATABASE_URL: ":memory:",
      GMAIL_USER: "bot@gmail.com",
      GMAIL_APP_PASSWORD: "app-password",
    });
    const instockHtml = readFixture("ae-black-xxs-instock.html");
    const mailer = createRecordingMailer();

    await runMonitorTick({
      db,
      config: baseConfig,
      fetchProduct: async () => ({
        kind: "html",
        status: 200,
        html: instockHtml,
      }),
      sendEmail: mailer.sendEmail,
      nowMs: 1_700_000_200_000,
    });

    expect(mailer.sent.map((m) => m.to)).toEqual([
      "r1@example.com",
      "r2@example.com",
    ]);
  });

  it("retries only unsent recipients idempotently without re-fetching AE and updates the in_stock log", async () => {
    const db = createTestDb();
    const config = makeConfig({
      aeProductId: "0496_1770_073",
      targetSizes: ["XXS"],
      adminEmail: configAdminEmail(),
      maxNotifyRetries: 3,
    });
    const instockHtml = readFixture("ae-black-xxs-instock.html");

    let failR2 = true;
    const mailer = createRecordingMailer((msg) => {
      if (msg.to === "r2@example.com" && failR2) {
        return { kind: "failed", error: "SMTP 421 temporary failure" };
      }
      return { kind: "sent", messageId: `id-${msg.to}` };
    });

    let fetchCount = 0;
    const fetchProduct = async (): Promise<AeFetchResult> => {
      fetchCount += 1;
      return { kind: "html", status: 200, html: instockHtml };
    };

    const t1 = 1_700_000_300_000;
    const tick1 = await runMonitorTick({
      db,
      config,
      fetchProduct,
      sendEmail: mailer.sendEmail,
      nowMs: t1,
    });

    expect(tick1).toMatchObject({
      kind: "checked",
      outcome: "in_stock",
      status: "restocked_retrying",
      notificationState: "partial",
    });
    expect(fetchCount).toBe(1);
    expect(mailer.sent.map((m) => m.to)).toEqual([
      "r1@example.com",
      "r2@example.com",
      "admin@example.com",
      "admin@example.com",
    ]);
    expect(mailer.sent[2]?.subject).toContain("BACK IN STOCK");
    expect(mailer.sent[3]?.subject).toContain("delivery failed");

    const pageAfterTick1 = await getCheckLogsPage(db, null, 10);
    expect(pageAfterTick1.items[0]?.notificationState).toBe("partial");
    expect(pageAfterTick1.items[0]?.detail).not.toContain("r2@example.com");
    expect(pageAfterTick1.items[0]?.detail).toContain("recipient 2");

    failR2 = false;
    mailer.sent.length = 0;

    const t2 = t1 + 60_000;
    const tick2 = await runMonitorTick({
      db,
      config,
      fetchProduct,
      sendEmail: mailer.sendEmail,
      nowMs: t2,
    });

    expect(tick2).toMatchObject({
      kind: "retried_notifications",
      status: "completed",
      notificationState: "sent",
    });
    expect(fetchCount).toBe(1);
    expect(mailer.sent.map((m) => m.to)).toEqual(["r2@example.com"]);

    const state = await readMonitorState(db);
    expect(state.status).toBe("completed");
    expect(state.recipient1SentAt).toBe(t1);
    expect(state.recipient2SentAt).toBe(t2);
    expect(state.notifyAttempts).toBe(2);

    const pageAfterTick2 = await getCheckLogsPage(db, null, 10);
    expect(pageAfterTick2.items).toHaveLength(1);
    expect(pageAfterTick2.items[0]?.notificationState).toBe("sent");
  });

  it("stops retrying after maxNotifyRetries and notifies admin on final failure", async () => {
    const db = createTestDb();
    const config = makeConfig({
      aeProductId: "0496_1770_073",
      targetSizes: ["XXS"],
      maxNotifyRetries: 2,
    });
    const instockHtml = readFixture("ae-black-xxs-instock.html");

    const mailer = createRecordingMailer((msg) => {
      if (msg.to === "r1@example.com" || msg.to === "r2@example.com") {
        return { kind: "failed", error: "550 mailbox unavailable" };
      }
      return { kind: "sent", messageId: "admin-ok" };
    });

    const t1 = 1_700_000_400_000;
    const first = await runMonitorTick({
      db,
      config,
      fetchProduct: async () => ({
        kind: "html",
        status: 200,
        html: instockHtml,
      }),
      sendEmail: mailer.sendEmail,
      nowMs: t1,
    });
    expect(first).toMatchObject({
      kind: "checked",
      status: "restocked_retrying",
      notificationState: "failed",
    });

    mailer.sent.length = 0;
    const second = await runMonitorTick({
      db,
      config,
      fetchProduct: async () => {
        throw new Error("should not fetch AE during retry");
      },
      sendEmail: mailer.sendEmail,
      nowMs: t1 + 60_000,
    });
    expect(second).toMatchObject({
      kind: "retried_notifications",
      status: "completed",
      notificationState: "failed",
    });
    expect(mailer.sent.map((m) => m.to)).toEqual([
      "r1@example.com",
      "r2@example.com",
      "admin@example.com",
    ]);
    expect(mailer.sent[2]?.text).toContain("final attempt exhausted");
  });

  it("tracks consecutive failures, sends one outage alert after outageAlertHours, and sends recovery email on next OOS check", async () => {
    const db = createTestDb();
    const config = makeConfig({ outageAlertHours: 2 });
    const oosHtml = readFixture("ae-twine-oos.html");
    const mailer = createRecordingMailer();

    const t0 = 1_700_000_500_000;
    await ensureSchema(db, t0);

    const rateLimitedTick = await runMonitorTick({
      db,
      config,
      fetchProduct: async () => ({
        kind: "rate_limited",
        status: 429,
        reason: "HTTP 429",
      }),
      sendEmail: mailer.sendEmail,
      nowMs: t0 + 30 * 60_000,
    });
    expect(rateLimitedTick).toMatchObject({
      kind: "checked",
      outcome: "rate_limited",
      status: "monitoring",
    });
    expect(mailer.sent).toHaveLength(0);

    const twoHoursLater = t0 + 2 * 3_600_000;
    const blockedTick = await runMonitorTick({
      db,
      config,
      fetchProduct: async () => ({
        kind: "html",
        status: 200,
        html: "<title>Access Denied</title><p>Reference #18.123</p>",
      }),
      sendEmail: mailer.sendEmail,
      nowMs: twoHoursLater,
    });
    expect(blockedTick).toMatchObject({
      kind: "checked",
      outcome: "rate_limited",
    });
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]?.to).toBe("admin@example.com");
    expect(mailer.sent[0]?.subject).toContain("outage");

    const errorTick = await runMonitorTick({
      db,
      config,
      fetchProduct: async () => ({
        kind: "error",
        status: 503,
        reason: "HTTP 503",
      }),
      sendEmail: mailer.sendEmail,
      nowMs: twoHoursLater + 300_000,
    });
    expect(errorTick).toMatchObject({
      kind: "checked",
      outcome: "check_failed",
    });
    expect(mailer.sent).toHaveLength(1);

    let state = await readMonitorState(db);
    expect(state.consecutiveFailures).toBe(3);
    expect(state.outageAlertSentAt).toBe(twoHoursLater);
    expect(state.lastSuccessAt).toBeNull();

    const recovered = await runMonitorTick({
      db,
      config,
      fetchProduct: async () => ({
        kind: "html",
        status: 200,
        html: oosHtml,
      }),
      sendEmail: mailer.sendEmail,
      nowMs: twoHoursLater + 600_000,
    });
    expect(recovered).toMatchObject({
      kind: "checked",
      outcome: "out_of_stock",
    });
    expect(mailer.sent).toHaveLength(2);
    expect(mailer.sent[1]?.subject).toContain("recovered");

    state = await readMonitorState(db);
    expect(state.consecutiveFailures).toBe(0);
    expect(state.outageAlertSentAt).toBeNull();
    expect(state.lastSuccessAt).toBe(twoHoursLater + 600_000);
  });

  it("enforces lease exclusivity, reclaims expired leases, and releases lease on thrown errors", async () => {
    const db = createTestDb();
    const config = makeConfig();
    const oosHtml = readFixture("ae-twine-oos.html");
    const mailer = createRecordingMailer();
    const t0 = 1_700_000_600_000;

    await ensureSchema(db, t0);
    expect(await claimLease(db, t0, 30_000)).toBe(true);

    let fetchCount = 0;
    const skipped = await runMonitorTick({
      db,
      config,
      fetchProduct: async () => {
        fetchCount += 1;
        return { kind: "html", status: 200, html: oosHtml };
      },
      sendEmail: mailer.sendEmail,
      nowMs: t0 + 10_000,
    });
    expect(skipped).toEqual({ kind: "skipped", reason: "leased" });
    expect(fetchCount).toBe(0);

    await expect(
      runMonitorTick({
        db,
        config,
        fetchProduct: async () => {
          throw new Error("boom");
        },
        sendEmail: mailer.sendEmail,
        nowMs: t0 + 30_000,
      }),
    ).rejects.toThrow("boom");

    const stateAfterThrow = await readMonitorState(db);
    expect(stateAfterThrow.leaseUntil).toBeNull();

    const recovered = await runMonitorTick({
      db,
      config,
      fetchProduct: async () => ({ kind: "html", status: 200, html: oosHtml }),
      sendEmail: mailer.sendEmail,
      nowMs: t0 + 31_000,
    });
    expect(recovered).toMatchObject({
      kind: "checked",
      outcome: "out_of_stock",
    });
  });

  it("paginates check_logs with keyset cursors and supports resetMonitorState", async () => {
    const db = createTestDb();
    const config = makeConfig();
    const oosHtml = readFixture("ae-twine-oos.html");
    const mailer = createRecordingMailer();

    for (let i = 0; i < 5; i += 1) {
      await runMonitorTick({
        db,
        config,
        fetchProduct: async () => ({
          kind: "html",
          status: 200,
          html: oosHtml,
        }),
        sendEmail: mailer.sendEmail,
        nowMs: 1_700_000_700_000 + i * 1_000,
      });
    }

    const page1 = await getCheckLogsPage(db, null, 2);
    expect(page1.items.map((item) => item.id)).toEqual([5, 4]);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBe(4);

    const page2 = await getCheckLogsPage(db, page1.nextCursor, 2);
    expect(page2.items.map((item) => item.id)).toEqual([3, 2]);
    expect(page2.hasMore).toBe(true);
    expect(page2.nextCursor).toBe(2);

    const page3 = await getCheckLogsPage(db, page2.nextCursor, 2);
    expect(page3.items.map((item) => item.id)).toEqual([1]);
    expect(page3.hasMore).toBe(false);
    expect(page3.nextCursor).toBeNull();

    await resetMonitorState(db, 1_700_000_800_000);
    const resetState = await readMonitorState(db);
    expect(resetState.status).toBe("monitoring");
    expect(resetState.lastCheckedAt).toBeNull();
    expect(resetState.restockedAt).toBeNull();
    expect(resetState.restockedSizes).toEqual([]);
    expect(resetState.notifyAttempts).toBe(0);

    const logsAfterReset = await getCheckLogsPage(db, null, 10);
    expect(logsAfterReset.items).toEqual([]);
  });

  it("serves status, keyset-paginated checks, cron auth, and admin routes against a SQLite file", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "gb-route-test-"));
    tempDirs.push(dir);
    const dbFile = path.join(dir, "monitor.db");
    const dbUrl = `file:${dbFile}`;

    const prevEnv = {
      TURSO_DATABASE_URL: process.env.TURSO_DATABASE_URL,
      TURSO_AUTH_TOKEN: process.env.TURSO_AUTH_TOKEN,
      TARGET_SIZES: process.env.TARGET_SIZES,
      CHECK_INTERVAL_SECONDS: process.env.CHECK_INTERVAL_SECONDS,
      ADMIN_SECRET: process.env.ADMIN_SECRET,
      CRON_SECRET: process.env.CRON_SECRET,
      ALERT_EMAILS: process.env.ALERT_EMAILS,
      ADMIN_EMAIL: process.env.ADMIN_EMAIL,
      GMAIL_USER: process.env.GMAIL_USER,
      GMAIL_APP_PASSWORD: process.env.GMAIL_APP_PASSWORD,
    };

    process.env.TURSO_DATABASE_URL = dbUrl;
    delete process.env.TURSO_AUTH_TOKEN;
    process.env.TARGET_SIZES = "S,S Short";
    process.env.CHECK_INTERVAL_SECONDS = "300";
    process.env.ADMIN_SECRET = "route-admin-secret";
    process.env.CRON_SECRET = "route-cron-secret";
    process.env.ALERT_EMAILS = "r1@example.com,r2@example.com";
    process.env.ADMIN_EMAIL = "admin@example.com";
    process.env.GMAIL_USER = "bot@gmail.com";
    process.env.GMAIL_APP_PASSWORD = "app-password";

    const statusPayloadSchema = z.object({
      status: z.string(),
      available: z.boolean(),
      targetSizes: z.array(z.string()),
    });
    const checksPayloadSchema = z.object({
      items: z.array(z.object({ outcome: z.string() })),
      hasMore: z.boolean(),
    });
    const resetPayloadSchema = z.object({
      ok: z.boolean(),
      status: z.string(),
      snapshot: z.object({ lastCheckedAt: z.number().nullable() }),
    });

    try {
      const db = createDbClient(dbUrl);
      openClients.push(db);
      await ensureSchema(db, 1_700_000_900_000);
      const oosHtml = readFixture("ae-twine-oos.html");
      const config = makeConfig({ tursoDatabaseUrl: dbUrl });
      const mailer = createRecordingMailer();

      await runMonitorTick({
        db,
        config,
        fetchProduct: async () => ({
          kind: "html",
          status: 200,
          html: oosHtml,
        }),
        sendEmail: mailer.sendEmail,
        nowMs: 1_700_000_910_000,
      });

      const statusRes = await getStatusRoute();
      expect(statusRes.status).toBe(200);
      expect(statusRes.headers.get("Cache-Control")).toBe("no-store");
      const statusBody = statusPayloadSchema.parse(await statusRes.json());
      expect(statusBody.status).toBe("monitoring");
      expect(statusBody.available).toBe(false);
      expect(statusBody.targetSizes).toEqual(["S", "S Short"]);

      const badChecksRes = await getChecksRoute(
        new Request("http://localhost/api/checks?cursor=abc"),
      );
      expect(badChecksRes.status).toBe(400);

      const checksRes = await getChecksRoute(
        new Request("http://localhost/api/checks?limit=10"),
      );
      expect(checksRes.status).toBe(200);
      expect(checksRes.headers.get("Cache-Control")).toBe("no-store");
      const checksBody = checksPayloadSchema.parse(await checksRes.json());
      expect(checksBody.items).toHaveLength(1);
      expect(checksBody.items[0]?.outcome).toBe("out_of_stock");

      const unauthCron = await postCronCheckRoute(
        new Request("http://localhost/api/cron/check", {
          method: "POST",
          headers: { Authorization: "Bearer wrong-secret" },
        }),
      );
      expect(unauthCron.status).toBe(401);

      const unauthMockRestock = await postMockRestockRoute(
        new Request("http://localhost/api/admin/mock-restock", {
          method: "POST",
        }),
      );
      expect(unauthMockRestock.status).toBe(401);

      const badMockRestock = await postMockRestockRoute(
        new Request("http://localhost/api/admin/mock-restock", {
          method: "POST",
          headers: { Authorization: "Bearer route-admin-secret" },
          body: JSON.stringify({ sizes: ["InvalidSize"] }),
        }),
      );
      expect(badMockRestock.status).toBe(400);

      const unauthReset = await postResetRoute(
        new Request("http://localhost/api/admin/reset", { method: "POST" }),
      );
      expect(unauthReset.status).toBe(401);

      const okReset = await postResetRoute(
        new Request("http://localhost/api/admin/reset", {
          method: "POST",
          headers: { Authorization: "Bearer route-admin-secret" },
        }),
      );
      expect(okReset.status).toBe(200);
      const resetBody = resetPayloadSchema.parse(await okReset.json());
      expect(resetBody.ok).toBe(true);
      expect(resetBody.status).toBe("monitoring");
      expect(resetBody.snapshot.lastCheckedAt).toBeNull();
    } finally {
      for (const [key, value] of Object.entries(prevEnv)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
  });
});

function configAdminEmail(): AppConfig["adminEmail"] {
  return makeConfig().adminEmail;
}

function buildPdpHtml(
  productId: string,
  sizes: readonly { name: string; inStock: boolean }[],
): string {
  const skus = sizes.map((size, index) => ({
    skuId: `sku-${index + 1}`,
    sizeName: size.name,
    level: size.inStock ? 0 : 2,
  }));
  const payload = {
    data: { id: productId, type: "pdp" },
    included: [
      {
        id: productId,
        type: "product",
        attributes: { hasInventory: true },
        relationships: {
          skus: { data: skus.map((sku) => ({ id: sku.skuId, type: "sku" })) },
        },
      },
      ...skus.map((sku) => ({
        id: sku.skuId,
        type: "sku",
        attributes: { sizeName: sku.sizeName },
        relationships: {
          inventory: { data: { id: sku.skuId, type: "sku-inventory" } },
        },
      })),
      ...skus.map((sku) => ({
        id: sku.skuId,
        type: "sku-inventory",
        attributes: { level: sku.level },
      })),
    ],
  };
  return `<!DOCTYPE html><html><body><script type="fastboot/shoebox" id="shoebox-pdp">${JSON.stringify(payload)}</script></body></html>`;
}

describe("per-size tracking", () => {
  const productId = "0496_1770_201";

  function twoSizeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
    return makeConfig({ aeProductId: productId, targetSizes: ["XS", "S"], ...overrides });
  }

  function page(xs: boolean, s: boolean): AeFetchResult {
    return {
      kind: "html",
      status: 200,
      html: buildPdpHtml(productId, [
        { name: "XS", inStock: xs },
        { name: "S", inStock: s },
        { name: "M", inStock: true },
      ]),
    };
  }

  it("alerts once per size and keeps watching until every target size is found", async () => {
    const db = createTestDb();
    const config = twoSizeConfig();
    const mailer = createRecordingMailer();
    let current = page(true, false);
    const tick = (nowMs: number) =>
      runMonitorTick({
        db,
        config,
        fetchProduct: async () => current,
        sendEmail: mailer.sendEmail,
        nowMs,
      });

    const t1 = 1_700_100_000_000;
    expect(await tick(t1)).toMatchObject({
      kind: "checked",
      outcome: "in_stock",
      status: "monitoring",
      notificationState: "sent",
      matchedSizes: ["XS"],
    });
    expect(mailer.sent.map((m) => m.to)).toEqual([
      "r1@example.com",
      "r2@example.com",
      "admin@example.com",
    ]);
    for (const msg of mailer.sent) {
      expect(msg.text).toContain("Restocked sizes: XS");
      expect(msg.text).not.toContain("XS, S");
    }
    const afterFirst = await readMonitorState(db);
    expect(afterFirst.foundSizes).toEqual(["XS"]);
    expect(afterFirst.status).toBe("monitoring");

    const snapshot = await getStatusSnapshot(
      db,
      { targetSizes: config.targetSizes, checkIntervalSeconds: config.checkIntervalSeconds },
      t1 + 1_000,
    );
    expect(snapshot.available).toBe(true);
    expect(snapshot.status).toBe("monitoring");
    expect(snapshot.restockedSizes).toEqual(["XS"]);
    expect(snapshot.nextCheckAt).toBe(t1 + 300_000);

    const t2 = t1 + 300_000;
    const second = await tick(t2);
    expect(second).toMatchObject({
      kind: "checked",
      outcome: "out_of_stock",
      status: "monitoring",
      notificationState: "not_needed",
    });
    if (second.kind !== "checked") throw new Error("expected a check");
    expect(second.detail).toContain("S (level 2)");
    expect(second.detail).toContain("already found: XS");
    expect(second.detail).not.toContain("XS (level");
    expect(mailer.sent).toHaveLength(3);

    current = page(true, true);
    const t3 = t2 + 300_000;
    expect(await tick(t3)).toMatchObject({
      kind: "checked",
      outcome: "in_stock",
      status: "completed",
      notificationState: "sent",
      matchedSizes: ["S"],
    });
    const secondRound = mailer.sent.slice(3);
    expect(secondRound.map((m) => m.to)).toEqual([
      "r1@example.com",
      "r2@example.com",
      "admin@example.com",
    ]);
    for (const msg of secondRound) {
      expect(msg.text).toContain("Restocked sizes: S");
      expect(msg.text).not.toContain("Restocked sizes: XS");
    }

    const finalState = await readMonitorState(db);
    expect(finalState.foundSizes).toEqual(["XS", "S"]);
    expect(await tick(t3 + 300_000)).toEqual({ kind: "skipped", reason: "completed" });
    expect(mailer.sent).toHaveLength(6);

    const logs = await getCheckLogsPage(db, null, 10);
    expect(logs.items.map((item) => item.outcome)).toEqual([
      "in_stock",
      "out_of_stock",
      "in_stock",
    ]);
    expect(logs.items[0]?.matchedSizes).toEqual(["S"]);
    expect(logs.items[2]?.detail).toContain("still watching: S");
  });

  it("completes immediately when every target size restocks at once", async () => {
    const db = createTestDb();
    const mailer = createRecordingMailer();
    const result = await runMonitorTick({
      db,
      config: twoSizeConfig(),
      fetchProduct: async () => page(true, true),
      sendEmail: mailer.sendEmail,
      nowMs: 1_700_200_000_000,
    });
    expect(result).toMatchObject({ status: "completed", matchedSizes: ["XS", "S"] });
    expect(mailer.sent).toHaveLength(3);
  });

  it("returns to monitoring after email retries finish when sizes are still unfound", async () => {
    const db = createTestDb();
    const config = twoSizeConfig({ maxNotifyRetries: 3 });
    let failR2 = true;
    const mailer = createRecordingMailer((msg) =>
      msg.to === "r2@example.com" && failR2
        ? { kind: "failed", error: "SMTP 421" }
        : { kind: "sent", messageId: `id-${msg.to}` },
    );
    let fetchCount = 0;
    const tick = (nowMs: number) =>
      runMonitorTick({
        db,
        config,
        fetchProduct: async () => {
          fetchCount += 1;
          return page(true, false);
        },
        sendEmail: mailer.sendEmail,
        nowMs,
      });

    const t1 = 1_700_300_000_000;
    expect(await tick(t1)).toMatchObject({
      status: "restocked_retrying",
      notificationState: "partial",
      matchedSizes: ["XS"],
    });

    failR2 = false;
    expect(await tick(t1 + 300_000)).toMatchObject({
      kind: "retried_notifications",
      status: "monitoring",
      notificationState: "sent",
    });
    expect(fetchCount).toBe(1);

    const resumed = await tick(t1 + 600_000);
    expect(resumed).toMatchObject({ kind: "checked", outcome: "out_of_stock", status: "monitoring" });
    expect(fetchCount).toBe(2);
    const restockEmailsTo = mailer.sent
      .filter((m) => m.subject.includes("BACK IN STOCK"))
      .map((m) => m.to);
    expect(restockEmailsTo.filter((to) => to === "r2@example.com")).toHaveLength(2);
    expect(restockEmailsTo.filter((to) => to === "r1@example.com")).toHaveLength(1);
  });

  it("migrates an existing database without the found sizes column and reset clears it", async () => {
    const db = createTestDb();
    await db.batch(
      [
        `CREATE TABLE monitor_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          status TEXT NOT NULL CHECK (status IN ('monitoring', 'restocked_retrying', 'completed')),
          monitoring_started_at INTEGER NOT NULL,
          restocked_at INTEGER,
          restocked_sizes_json TEXT NOT NULL DEFAULT '[]',
          recipient_1_sent_at INTEGER,
          recipient_2_sent_at INTEGER,
          notify_attempts INTEGER NOT NULL DEFAULT 0,
          last_checked_at INTEGER,
          last_success_at INTEGER,
          consecutive_failures INTEGER NOT NULL DEFAULT 0,
          outage_alert_sent_at INTEGER,
          lease_until INTEGER
        )`,
        `INSERT INTO monitor_state (id, status, monitoring_started_at, restocked_at, restocked_sizes_json, notify_attempts, consecutive_failures)
         VALUES (1, 'completed', 1, 2, '["XS"]', 1, 0)`,
      ],
      "write",
    );

    await ensureSchema(db, 10);
    await ensureSchema(db, 20);
    const migrated = await readMonitorState(db);
    expect(migrated.status).toBe("completed");
    expect(migrated.foundSizes).toEqual(["XS"]);

    await resetMonitorState(db, 30);
    const reset = await readMonitorState(db);
    expect(reset.status).toBe("monitoring");
    expect(reset.foundSizes).toEqual([]);
  });
});

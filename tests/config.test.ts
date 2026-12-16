import { describe, expect, it } from "vitest";
import { loadAdminSecret, loadConfig, loadReadOnlyConfig } from "@/lib/config";

function createValidEnv(
  overrides: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "test",
    TARGET_SIZES: " S , S Short ",
    ALERT_EMAILS: "first@example.com, second@example.com",
    ADMIN_EMAIL: "admin@example.com",
    CRON_SECRET: "cron-secret-123",
    ADMIN_SECRET: "admin-secret-456",
    TURSO_DATABASE_URL: "file:./local.db",
    TURSO_AUTH_TOKEN: "",
    GMAIL_USER: "sender@gmail.com",
    GMAIL_APP_PASSWORD: "abcd-efgh-ijkl-mnop",
    ...overrides,
  };
}

describe("config loaders", () => {
  it("parses valid full config with defaults and trimmed values", () => {
    const config = loadConfig(createValidEnv());

    expect(config.aeProductId).toBe("0496_1770_201");
    expect(config.aeProductUrl).toContain("0496_1770_201");
    expect(config.targetSizes).toEqual(["S", "S Short"]);
    expect(config.checkIntervalSeconds).toBe(300);
    expect(config.alertEmails).toEqual([
      "first@example.com",
      "second@example.com",
    ]);
    expect(config.adminEmail).toBe("admin@example.com");
    expect(config.outageAlertHours).toBe(2);
    expect(config.maxNotifyRetries).toBe(3);
    expect(config.tursoAuthToken).toBeUndefined();
  });

  it("rejects empty or comma-only TARGET_SIZES", () => {
    expect(() => loadConfig(createValidEnv({ TARGET_SIZES: "" }))).toThrow();
    expect(() => loadConfig(createValidEnv({ TARGET_SIZES: " , , " }))).toThrow();
  });

  it("enforces exactly 2 distinct valid emails in ALERT_EMAILS", () => {
    expect(() =>
      loadConfig(createValidEnv({ ALERT_EMAILS: "onlyone@example.com" })),
    ).toThrow();

    expect(() =>
      loadConfig(
        createValidEnv({
          ALERT_EMAILS: "a@example.com,b@example.com,c@example.com",
        }),
      ),
    ).toThrow();

    expect(() =>
      loadConfig(
        createValidEnv({
          ALERT_EMAILS: "not-an-email,b@example.com",
        }),
      ),
    ).toThrow();

    expect(() =>
      loadConfig(
        createValidEnv({
          ALERT_EMAILS: "Same@example.com, same@example.com",
        }),
      ),
    ).toThrow();
  });

  it("rejects out-of-range check interval and notify retries", () => {
    expect(() =>
      loadConfig(createValidEnv({ CHECK_INTERVAL_SECONDS: "30" })),
    ).toThrow();
    expect(() =>
      loadConfig(createValidEnv({ MAX_NOTIFY_RETRIES: "0" })),
    ).toThrow();
    expect(() =>
      loadConfig(createValidEnv({ MAX_NOTIFY_RETRIES: "11" })),
    ).toThrow();
  });

  it("loads read-only config with minimal env and rejects missing DB URL", () => {
    const readOnly = loadReadOnlyConfig({
      NODE_ENV: "test",
      TURSO_DATABASE_URL: "file:./test.db",
      TURSO_AUTH_TOKEN: "  token-xyz  ",
    });

    expect(readOnly).toEqual({
      targetSizes: ["S"],
      checkIntervalSeconds: 300,
      tursoDatabaseUrl: "file:./test.db",
      tursoAuthToken: "token-xyz",
    });

    expect(() => loadReadOnlyConfig({ NODE_ENV: "test" })).toThrow();
  });

  it("loads ADMIN_SECRET and rejects blank values", () => {
    expect(
      loadAdminSecret({ NODE_ENV: "test", ADMIN_SECRET: "  secret-ok  " }),
    ).toBe("secret-ok");
    expect(() =>
      loadAdminSecret({ NODE_ENV: "test", ADMIN_SECRET: "   " }),
    ).toThrow();
    expect(() => loadAdminSecret({ NODE_ENV: "test" })).toThrow();
  });
});

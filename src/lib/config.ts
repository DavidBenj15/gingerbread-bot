import { z } from "zod";
import type { AppConfig, EmailAddress } from "./types";

const emailSchema = z
  .string()
  .trim()
  .email()
  .transform((value) => value as EmailAddress);

const nonEmptySizesSchema = z
  .string()
  .transform((raw) =>
    raw
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0),
  )
  .refine((parts): parts is [string, ...string[]] => parts.length >= 1, {
    message: "TARGET_SIZES must contain at least one size",
  });

const alertEmailsSchema = z
  .string()
  .transform((raw) =>
    raw
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0),
  )
  .refine((parts) => parts.length === 2, {
    message: "ALERT_EMAILS must contain exactly 2 comma-separated email addresses",
  })
  .transform((parts, ctx): readonly [EmailAddress, EmailAddress] => {
    const first = emailSchema.safeParse(parts[0]);
    const second = emailSchema.safeParse(parts[1]);
    if (!first.success || !second.success) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "ALERT_EMAILS must contain valid email addresses",
      });
      return z.NEVER;
    }
    if (first.data.toLowerCase() === second.data.toLowerCase()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "ALERT_EMAILS must contain 2 distinct email addresses",
      });
      return z.NEVER;
    }
    return [first.data, second.data];
  });

const fullEnvSchema = z.object({
  AE_PRODUCT_URL: z
    .string()
    .url()
    .default(
      "https://www.ae.com/us/en/p/aerie/pajamas/aerie-real-soft-piping-pj-pant/0496_1770_201",
    ),
  AE_PRODUCT_ID: z.string().trim().min(1).default("0496_1770_201"),
  TARGET_SIZES: nonEmptySizesSchema,
  CHECK_INTERVAL_SECONDS: z.coerce.number().int().min(60).default(300),
  ALERT_EMAILS: alertEmailsSchema,
  ADMIN_EMAIL: emailSchema,
  OUTAGE_ALERT_HOURS: z.coerce.number().positive().default(2),
  MAX_NOTIFY_RETRIES: z.coerce.number().int().min(1).max(10).default(3),
  CRON_SECRET: z.string().trim().min(1),
  ADMIN_SECRET: z.string().trim().min(1),
  TURSO_DATABASE_URL: z.string().trim().min(1),
  TURSO_AUTH_TOKEN: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
  GMAIL_USER: z.string().trim().min(1),
  GMAIL_APP_PASSWORD: z.string().trim().min(1),
});

const readOnlyEnvSchema = z.object({
  TARGET_SIZES: nonEmptySizesSchema.default("S"),
  CHECK_INTERVAL_SECONDS: z.coerce.number().int().min(60).default(300),
  TURSO_DATABASE_URL: z.string().trim().min(1),
  TURSO_AUTH_TOKEN: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
});

export interface ReadOnlyConfig {
  targetSizes: readonly [string, ...string[]];
  checkIntervalSeconds: number;
  tursoDatabaseUrl: string;
  tursoAuthToken?: string;
}

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
): AppConfig {
  const parsed = fullEnvSchema.parse(env);
  return {
    aeProductUrl: parsed.AE_PRODUCT_URL,
    aeProductId: parsed.AE_PRODUCT_ID,
    targetSizes: parsed.TARGET_SIZES,
    checkIntervalSeconds: parsed.CHECK_INTERVAL_SECONDS,
    alertEmails: parsed.ALERT_EMAILS,
    adminEmail: parsed.ADMIN_EMAIL,
    outageAlertHours: parsed.OUTAGE_ALERT_HOURS,
    maxNotifyRetries: parsed.MAX_NOTIFY_RETRIES,
    cronSecret: parsed.CRON_SECRET,
    adminSecret: parsed.ADMIN_SECRET,
    tursoDatabaseUrl: parsed.TURSO_DATABASE_URL,
    tursoAuthToken: parsed.TURSO_AUTH_TOKEN,
    gmailUser: parsed.GMAIL_USER,
    gmailAppPassword: parsed.GMAIL_APP_PASSWORD,
  };
}

export function loadReadOnlyConfig(
  env: Record<string, string | undefined> = process.env,
): ReadOnlyConfig {
  const parsed = readOnlyEnvSchema.parse(env);
  return {
    targetSizes: parsed.TARGET_SIZES,
    checkIntervalSeconds: parsed.CHECK_INTERVAL_SECONDS,
    tursoDatabaseUrl: parsed.TURSO_DATABASE_URL,
    tursoAuthToken: parsed.TURSO_AUTH_TOKEN,
  };
}

export function loadAdminSecret(
  env: Record<string, string | undefined> = process.env,
): string {
  return z.string().trim().min(1).parse(env.ADMIN_SECRET);
}

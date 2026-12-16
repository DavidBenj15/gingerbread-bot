import { z } from "zod";
import { fetchAeProductHtml } from "@/lib/ae-client";
import { loadConfig } from "@/lib/config";
import { getDbClient } from "@/lib/db";
import { createGmailSender } from "@/lib/mailer";
import { runMonitorTick } from "@/lib/monitor-service";
import { isAuthorizedBearer, jsonNoStore } from "../../_lib/route-helpers";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const cronSecretSchema = z.string().trim().min(1);

export async function POST(request: Request) {
  const secretResult = cronSecretSchema.safeParse(process.env.CRON_SECRET);
  if (!secretResult.success) {
    console.error("[api/cron/check] CRON_SECRET is not configured");
    return jsonNoStore({ error: "Server misconfigured" }, 500);
  }

  if (!isAuthorizedBearer(request, secretResult.data)) {
    return jsonNoStore({ error: "Unauthorized" }, 401);
  }

  try {
    const config = loadConfig();
    const db = getDbClient(config.tursoDatabaseUrl, config.tursoAuthToken);
    const sendEmail = createGmailSender(
      config.gmailUser,
      config.gmailAppPassword,
    );
    const result = await runMonitorTick({
      db,
      config,
      fetchProduct: fetchAeProductHtml,
      sendEmail,
      nowMs: Date.now(),
    });
    return jsonNoStore(result, 200);
  } catch (err) {
    console.error("[api/cron/check] unhandled error during monitor tick", err);
    return jsonNoStore({ error: "Monitor tick failed" }, 500);
  }
}

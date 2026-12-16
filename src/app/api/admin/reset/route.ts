import { loadAdminSecret, loadReadOnlyConfig } from "@/lib/config";
import {
  ensureSchema,
  getDbClient,
  getStatusSnapshot,
  resetMonitorState,
} from "@/lib/db";
import { isAuthorizedBearer, jsonNoStore } from "../../_lib/route-helpers";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  let adminSecret: string;
  try {
    adminSecret = loadAdminSecret();
  } catch (err) {
    console.error("[api/admin/reset] ADMIN_SECRET is not configured", err);
    return jsonNoStore({ error: "Server misconfigured" }, 500);
  }

  if (!isAuthorizedBearer(request, adminSecret)) {
    return jsonNoStore({ error: "Unauthorized" }, 401);
  }

  try {
    const config = loadReadOnlyConfig();
    const db = getDbClient(config.tursoDatabaseUrl, config.tursoAuthToken);
    const nowMs = Date.now();
    await ensureSchema(db, nowMs);
    await resetMonitorState(db, nowMs);
    const snapshot = await getStatusSnapshot(
      db,
      {
        targetSizes: config.targetSizes,
        checkIntervalSeconds: config.checkIntervalSeconds,
      },
      nowMs,
    );
    return jsonNoStore({ ok: true, status: snapshot.status, snapshot }, 200);
  } catch (err) {
    console.error("[api/admin/reset] failed to reset monitor state", err);
    return jsonNoStore({ error: "Failed to reset monitor state" }, 500);
  }
}

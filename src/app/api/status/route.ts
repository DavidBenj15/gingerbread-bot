import { loadReadOnlyConfig } from "@/lib/config";
import { ensureSchema, getDbClient, getStatusSnapshot } from "@/lib/db";
import { jsonNoStore } from "../_lib/route-helpers";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const config = loadReadOnlyConfig();
    const db = getDbClient(config.tursoDatabaseUrl, config.tursoAuthToken);
    const nowMs = Date.now();
    await ensureSchema(db, nowMs);
    const snapshot = await getStatusSnapshot(
      db,
      {
        targetSizes: config.targetSizes,
        checkIntervalSeconds: config.checkIntervalSeconds,
      },
      nowMs,
    );
    return jsonNoStore(snapshot, 200);
  } catch (err) {
    console.error("[api/status] failed to read status", err);
    return jsonNoStore({ error: "Failed to load monitor status" }, 500);
  }
}

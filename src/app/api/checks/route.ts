import { z } from "zod";
import { loadReadOnlyConfig } from "@/lib/config";
import { ensureSchema, getCheckLogsPage, getDbClient } from "@/lib/db";
import { jsonNoStore } from "../_lib/route-helpers";

export const dynamic = "force-dynamic";

const DEFAULT_PAGE_LIMIT = 20;

const positiveIntStringSchema = z
  .string()
  .trim()
  .regex(/^\d+$/, "Must be a positive integer")
  .transform((value) => Number(value))
  .pipe(z.number().int().positive());

const checksQuerySchema = z.object({
  cursor: positiveIntStringSchema.nullable(),
  limit: positiveIntStringSchema.pipe(z.number().int().min(1).max(100)),
});

export async function GET(request: Request) {
  const url = new URL(request.url);
  const rawCursor = url.searchParams.get("cursor");
  const rawLimit = url.searchParams.get("limit");

  const parsedQuery = checksQuerySchema.safeParse({
    cursor: rawCursor,
    limit: rawLimit ?? String(DEFAULT_PAGE_LIMIT),
  });

  if (!parsedQuery.success) {
    return jsonNoStore(
      {
        error: "Invalid query parameters",
        issues: parsedQuery.error.issues,
      },
      400,
    );
  }

  try {
    const config = loadReadOnlyConfig();
    const db = getDbClient(config.tursoDatabaseUrl, config.tursoAuthToken);
    await ensureSchema(db);
    const page = await getCheckLogsPage(
      db,
      parsedQuery.data.cursor,
      parsedQuery.data.limit,
    );
    return jsonNoStore(page, 200);
  } catch (err) {
    console.error("[api/checks] failed to load check logs", err);
    return jsonNoStore({ error: "Failed to load check logs" }, 500);
  }
}

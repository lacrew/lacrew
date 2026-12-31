/** Query helpers for the durable "pay period schedule was cleared" mark. */

import { and, eq } from "drizzle-orm";
import { epochScheduleCleared } from "./schema/epochSchedule.js";
import type { DbHandle } from "./client.js";

/** The one epoch job of a single-org orchestrator. */
const EPOCH_KEY = "epoch";

export async function markEpochCleared(handle: DbHandle, orgId: string): Promise<void> {
  await handle.db
    .insert(epochScheduleCleared)
    .values({ orgId, key: EPOCH_KEY })
    .onConflictDoNothing({ target: [epochScheduleCleared.orgId, epochScheduleCleared.key] });
}

export async function clearEpochClearedMark(handle: DbHandle, orgId: string): Promise<void> {
  await handle.db
    .delete(epochScheduleCleared)
    .where(and(eq(epochScheduleCleared.orgId, orgId), eq(epochScheduleCleared.key, EPOCH_KEY)));
}

export async function isEpochCleared(handle: DbHandle, orgId: string): Promise<boolean> {
  const rows = await handle.db
    .select({ key: epochScheduleCleared.key })
    .from(epochScheduleCleared)
    .where(and(eq(epochScheduleCleared.orgId, orgId), eq(epochScheduleCleared.key, EPOCH_KEY)))
    .limit(1);
  return rows.length > 0;
}

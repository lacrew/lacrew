import { pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";

/**
 * The pay period schedule was cleared on purpose, so boot must not arm the
 * operator default in its place. A row here means "cleared"; no row means the
 * schedule was never set, and boot may apply the environment default.
 *
 * Keyed by org like every table, with `key` naming the job (`epoch`).
 */
export const epochScheduleCleared = pgTable(
  "orchestrator_epoch_cleared",
  {
    orgId: text("org_id").notNull().default("default"),
    key: text("key").notNull(),
    clearedAt: timestamp("cleared_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.orgId, table.key] })],
);

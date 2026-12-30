import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_ORG_ID,
  clearEpochClearedMark,
  getDatabaseSchema,
  getDatabaseUrl,
} from "@lacrew/db";
import { bootEpochCron } from "../epochCadence.js";
import { closeSharedDb, sharedDb } from "../dbPool.js";
import { PgBossQueue } from "./pg-boss.js";

describe("PgBossQueue", () => {
  it("starts and stops against DATABASE_URL", async (t) => {
    if (!getDatabaseUrl()) {
      t.skip("DATABASE_URL not set");
      return;
    }

    const q = new PgBossQueue();
    await q.start();
    const status = q.status();
    assert.equal(status.provider, "pg-boss");
    assert.equal(status.ready, true);

    const id = await q.enqueue("tick", { source: "test" });
    assert.ok(typeof id === "string" || id === null || id !== undefined);

    await q.stop();
    assert.equal(q.status().ready, false);
  });

  // This test rewrites the epoch schedule and its clear mark, so it runs only
  // in a schema of its own (DATABASE_SCHEMA), never beside a live orchestrator.
  it("leaves a cleared schedule cleared when a new cadence is rejected", async (t) => {
    if (!getDatabaseUrl() || !getDatabaseSchema()) {
      t.skip("DATABASE_URL and DATABASE_SCHEMA (a schema of its own) not set");
      return;
    }

    const q = new PgBossQueue();
    await q.start();
    try {
      await q.scheduleEpoch("0 0 * * 0");
      await q.unscheduleEpoch();
      assert.equal(await q.isEpochCleared(), true);

      // pg-boss refuses an impossible cron, so the set fails after the route has checked the shape.
      await assert.rejects(q.scheduleEpoch("99 99 * * *"));
      assert.equal(await q.isEpochCleared(), true, "a failed set does not undo the clear");
      assert.equal(await q.getScheduledEpochCron(), null);
    } finally {
      await q.stop();
    }

    // The restart after the failed set still arms nothing.
    const restarted = new PgBossQueue();
    await restarted.start();
    try {
      const cron = bootEpochCron({
        cleared: await restarted.isEpochCleared(),
        persisted: await restarted.getScheduledEpochCron(),
        envDefault: "*/5 * * * *",
      });
      assert.equal(cron, null, "boot does not re-arm the default after the failed set");
    } finally {
      const tidy = restarted;
      await tidy.unscheduleEpoch();
      await clearEpochClearedMark(sharedDb(), DEFAULT_ORG_ID);
      await tidy.stop();
      await closeSharedDb();
    }
  });

  it("keeps a cleared schedule cleared across a restart", async (t) => {
    if (!getDatabaseUrl() || !getDatabaseSchema()) {
      t.skip("DATABASE_URL and DATABASE_SCHEMA (a schema of its own) not set");
      return;
    }

    const before = new PgBossQueue();
    await before.start();
    try {
      await before.scheduleEpoch("0 0 * * 0");
      await before.unscheduleEpoch();
      assert.equal(await before.getScheduledEpochCron(), null);
    } finally {
      await before.stop();
    }

    // A restart reads the durable queue again, with the env default set.
    const after = new PgBossQueue();
    await after.start();
    try {
      const cleared = await after.isEpochCleared();
      assert.equal(cleared, true, "the clear survives the restart");
      const cron = bootEpochCron({
        cleared,
        persisted: await after.getScheduledEpochCron(),
        envDefault: "*/5 * * * *",
      });
      assert.equal(cron, null, "boot arms nothing, not the env default");
      if (cron) await after.scheduleEpoch(cron);
      else await after.unscheduleEpoch();
      assert.equal(await after.getScheduledEpochCron(), null, "no pay period schedule runs");

      // Setting a cadence again is not a clear any more.
      await after.scheduleEpoch("0 0 * * 0");
      assert.equal(await after.isEpochCleared(), false);
    } finally {
      await after.stop();
      // Leave the schema as this test found it: no clear mark, no schedule.
      const tidy = new PgBossQueue();
      await tidy.start();
      await tidy.unscheduleEpoch();
      await clearEpochClearedMark(sharedDb(), DEFAULT_ORG_ID);
      await tidy.stop();
      await closeSharedDb();
    }
  });
});

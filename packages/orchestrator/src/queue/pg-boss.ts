/**
 * Postgres-backed jobs via pg-boss (Supabase or Docker).
 * TODO: BullMQ + Upstash Redis adapter when concurrency needs Redis.
 */

import { PgBoss } from "pg-boss";
import {
  assertValidSchemaName,
  clearEpochClearedMark,
  DEFAULT_ORG_ID,
  getDatabaseSchema,
  getDatabaseUrl,
  isEpochCleared,
  markEpochCleared,
} from "@lacrew/db";
import { sharedDb } from "../dbPool.js";
import type { QueueHandlers, QueueJobName, QueueProvider, QueueStatus } from "./types.js";

const QUEUES: QueueJobName[] = ["epoch", "tick", "flow-cron", "webhook"];

export class PgBossQueue implements QueueProvider {
  readonly name = "pg-boss" as const;
  private boss: PgBoss | null = null;
  private ready = false;
  private epochSchedule: string | null = null;
  private flowCronSchedule: string | null = null;

  constructor(
    private readonly connectionString = getDatabaseUrl(),
    private readonly schema = getDatabaseSchema(),
  ) {}

  async start(handlers: QueueHandlers = {}): Promise<void> {
    if (!this.connectionString) {
      throw new Error("DATABASE_URL is required for PgBossQueue");
    }
    // pg-boss defaults to a `pgboss` schema, which every runtime against this
    // database shares — so two orchestrators would share one job queue and
    // either could `work()` the other's epoch or tick. That is worse than
    // sharing a table: it is one workspace's schedule executing under another
    // workspace's keys. When this runtime owns a schema, its queue lives there
    // too. (The non-graceful stop below is the scar from the shared case.)
    // The union of the two constructor overloads is not itself assignable to
    // either, so pick the call rather than the argument.
    const boss = this.schema
      ? new PgBoss({
          connectionString: this.connectionString,
          schema: assertValidSchemaName(this.schema),
        })
      : new PgBoss(this.connectionString);
    this.boss = boss;
    await boss.start();
    for (const q of QUEUES) {
      await boss.createQueue(q);
    }
    if (handlers.onEpoch) {
      await boss.work("epoch", async () => {
        await handlers.onEpoch!();
      });
    }
    if (handlers.onTick) {
      await boss.work("tick", async () => {
        await handlers.onTick!();
      });
    }
    if (handlers.onFlowCron) {
      await boss.work("flow-cron", async () => {
        await handlers.onFlowCron!();
      });
    }
    if (handlers.onWebhook) {
      // One job per accepted delivery, claimed by exactly one replica — which
      // is the half of webhook idempotency this layer owns. The other half is
      // the unique delivery key, which stops a *second* delivery from ever
      // becoming a second job.
      await boss.work<Record<string, unknown>>("webhook", async (jobs) => {
        for (const job of Array.isArray(jobs) ? jobs : [jobs]) {
          await handlers.onWebhook!(job.data ?? {});
        }
      });
    }
    this.ready = true;
  }

  async stop(): Promise<void> {
    this.ready = false;
    if (this.boss) {
      // Non-graceful: avoid hanging when another process also owns workers on this DB.
      await this.boss.stop({ graceful: false, timeout: 2_000 });
      this.boss = null;
    }
  }

  async enqueue(name: QueueJobName, data: Record<string, unknown> = {}): Promise<string | null> {
    if (!this.boss || !this.ready) throw new Error("PgBossQueue not started");
    return this.boss.send(name, data);
  }

  async scheduleEpoch(cron: string): Promise<void> {
    if (!this.boss || !this.ready) throw new Error("PgBossQueue not started");
    // pg-boss keys schedules by queue name, so this upserts the single "epoch"
    // schedule — the same call serves boot wiring and runtime reschedules.
    // A cron pg-boss rejects throws here, and the mark stays: the schedule is
    // still cleared, so a boot does not re-arm the default.
    await this.boss.schedule("epoch", cron, {});
    // Set again, so it is no longer cleared. This runs only once the schedule
    // is in place. If this delete fails after the schedule was set, the next
    // boot finds the mark and removes the schedule: the clear wins, never a
    // silent default.
    await clearEpochClearedMark(sharedDb(), DEFAULT_ORG_ID);
    this.epochSchedule = cron;
  }

  /**
   * The mark is written before the schedule is removed. If the removal then
   * fails, the next boot still finds the job cleared and removes it again; the
   * reverse order could leave a job that boot re-arms.
   */
  async unscheduleEpoch(): Promise<void> {
    if (!this.boss || !this.ready) throw new Error("PgBossQueue not started");
    await markEpochCleared(sharedDb(), DEFAULT_ORG_ID);
    await this.boss.unschedule("epoch");
    this.epochSchedule = null;
  }

  async isEpochCleared(): Promise<boolean> {
    return isEpochCleared(sharedDb(), DEFAULT_ORG_ID);
  }

  async getScheduledEpochCron(): Promise<string | null> {
    if (!this.boss || !this.ready) throw new Error("PgBossQueue not started");
    // Schedules live in Postgres, so a runtime-set cadence survives restart and
    // boot can read it back rather than reapplying the env default over it.
    const schedules = await this.boss.getSchedules();
    return schedules.find((s) => s.name === "epoch")?.cron ?? null;
  }

  /**
   * pg-boss holds a scheduling lock on the queue name, so N replicas sharing a
   * database still enqueue one sweep per tick, and one worker claims it.
   */
  async scheduleFlowCron(cron: string): Promise<void> {
    if (!this.boss || !this.ready) throw new Error("PgBossQueue not started");
    await this.boss.schedule("flow-cron", cron, {});
    this.flowCronSchedule = cron;
  }

  status(): QueueStatus {
    return {
      provider: "pg-boss",
      ready: this.ready,
      epochSchedule: this.epochSchedule,
      flowCronSchedule: this.flowCronSchedule,
    };
  }
}

import { afterAll, beforeAll, expect, inject, test } from "vite-plus/test";

import { DB_SCHEMA, openDatabase } from "../src/db/database.ts";
import { JobId } from "../src/db/types.ts";
import { type ApiClient, problemResponse, startSystem, submitJob, untilStatus } from "./harness.ts";
import { callTool, untilAborted } from "./scripted-model.ts";

// The Organization's monthly spend limit, against a real hub and Runner: which queued jobs it lets
// be sent, and what lets the others go.

const system = startSystem();

beforeAll(async () => {
  await system.start();
  await system.startRunner();
});
afterAll(() => system.stop());

/** Submits a job of its own Batch that may cost `modelBudgetUsd`. */
function submit(client: ApiClient, modelBudgetUsd: number) {
  return submitJob(client, {
    input: "Wait.",
    // Its own, so the Runner's prompt-cache warm-up holds no job behind another's first call.
    instructions: crypto.randomUUID(),
    outputContract: { schema: { type: "integer" } },
    modelBudgetUsd,
  });
}

test("the oldest jobs that fit in what the limit leaves start, and the others wait and say so", async () => {
  const owner = system.owner();
  expect(await owner.usage.getSpendLimit({})).toMatchObject({ monthlyUsd: null, jobsWaiting: 0 });
  await owner.usage.setSpendLimit({ monthlyUsd: 2.5 });
  system.model.setResponses([untilAborted, untilAborted, untilAborted, untilAborted]);
  const first = await submit(owner, 1);
  const large = await submit(owner, 2);
  // It fits, so the older job that does not holds it back no more than any other.
  const second = await submit(owner, 1);
  const third = await submit(owner, 1);
  await untilStatus(owner, first.id, "running");
  await untilStatus(owner, second.id, "running");
  for (const { id } of [large, third])
    expect(await owner.jobs.get({ id })).toMatchObject({
      status: "queued",
      blockedBy: "spendLimit",
    });
  const limit = await owner.usage.getSpendLimit({});
  expect(limit).toMatchObject({ monthlyUsd: 2.5, jobsWaiting: 2 });
  expect(limit.spentUsd + limit.reservedUsd).toBeCloseTo(2, 10);

  // A job that ends gives back what it did not spend.
  await owner.jobs.cancel({ id: first.id });
  await untilStatus(owner, third.id, "running");
  expect(await owner.jobs.get({ id: large.id })).toMatchObject({ blockedBy: "spendLimit" });

  // Without a limit, nothing waits.
  await owner.usage.setSpendLimit({ monthlyUsd: null });
  await untilStatus(owner, large.id, "running");
  for (const { id } of [second, third, large]) await owner.jobs.cancel({ id });
  for (const { id } of [second, third, large]) await untilStatus(owner, id, "cancelled");
});

test("what ended and paused jobs have cost this month counts against the limit", async () => {
  const owner = system.owner();
  const before = await owner.usage.getSpendLimit({});
  system.model.setResponses([
    callTool("submit_output", { value: 1 }),
    callTool("bash", { command: "sleep 600" }),
  ]);
  const ended = await submit(owner, 1);
  await untilStatus(owner, ended.id, "succeeded");
  const paused = await submit(owner, 1);
  await expect
    .poll(async () => (await owner.jobs.get({ id: paused.id })).activity?.[0]?.tools, {
      timeout: 10_000,
    })
    .toMatchObject([{ name: "bash", status: "running" }]);
  await owner.jobs.pause({ id: paused.id });
  await untilStatus(owner, paused.id, "paused");

  const costs = await Promise.all(
    [ended, paused].map(async ({ id }) => (await owner.jobs.get({ id })).usage.cost.totalUsd),
  );
  const spent = costs.reduce((sum, cost) => sum + cost, 0);
  expect(Math.min(...costs)).toBeGreaterThan(0);
  const limit = await owner.usage.setSpendLimit({ monthlyUsd: 1 });
  expect(limit.spentUsd).toBeCloseTo(before.spentUsd + spent, 10);
  expect(limit.reservedUsd).toBe(0);
  // Its budget is the whole limit, part of which is spent.
  const waiting = await submit(owner, 1);
  expect(await owner.jobs.get({ id: waiting.id })).toMatchObject({ blockedBy: "spendLimit" });

  // Paused since an earlier month, a job has spent nothing in this one. No API moves the clock.
  await using db = openDatabase(inject("databaseUrl"));
  await db
    .withSchema(DB_SCHEMA)
    .updateTable("jobProgress")
    .set({ lastReportedAt: new Date(Date.now() - 32 * 24 * 60 * 60 * 1000) })
    .where("jobId", "=", JobId(paused.id))
    .execute();
  const later = await owner.usage.getSpendLimit({});
  expect(later.spentUsd).toBeCloseTo(limit.spentUsd - (costs[1] ?? 0), 10);
});

test("only an owner or admin reads or sets the limit", async () => {
  const member = await system.addMember({ email: "member@example.com", name: "Member" });
  const { client: key } = await system.createApiKey();
  for (const { client, status } of [
    { client: member.client, status: 403 },
    { client: key, status: 401 },
  ]) {
    const refused = { cause: problemResponse({ status }) };
    await expect(client.usage.getSpendLimit({})).rejects.toMatchObject(refused);
    await expect(client.usage.setSpendLimit({ monthlyUsd: 5 })).rejects.toMatchObject(refused);
  }
});

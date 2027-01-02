import { Duration } from "effect";
import { afterAll, assert, beforeAll, describe, expect, inject, test, vi } from "vite-plus/test";

import { DB_SCHEMA, openDatabase, plusDuration } from "../src/db/database.ts";
import { JobId } from "../src/db/types.ts";
import {
  type ApiClient,
  blobRef,
  fileKeyOf,
  isStored,
  runSweep,
  startSystem,
  untilStatus,
  uploadContent,
} from "./harness.ts";
import { callTool, providerError } from "./scripted-model.ts";

// Where files are in a bucket, as on the suite's Workers hub, a closed job's input text and events
// move there, and callers must not see a difference.

const system = startSystem();

/** What a caller reads by following the pages of `limit` events from `after` on, to the last one. */
async function follow(
  client: ApiClient,
  id: string,
  order: "asc" | "desc",
  after: number,
  limit: number,
) {
  const events = [];
  let cursor = after;
  for (;;) {
    const page = await client.jobs.events({ id, order, after: cursor, limit });
    events.push(...page.events);
    const last = page.events.at(-1);
    if (!page.hasMore || !last) return { events, status: page.status, job: page.job };
    cursor = last.id;
  }
}

/** What a caller reads in both orders, in small pages and from every event on in full ones. */
async function everyReading(client: ApiClient, id: string) {
  const whole = await follow(client, id, "asc", 0, 2);
  const readings = [whole, await follow(client, id, "desc", 0, 2)];
  for (const order of ["asc", "desc"] as const) {
    for (const { id: after } of whole.events) {
      readings.push(await follow(client, id, order, after, 100));
    }
  }
  return readings;
}

/** Dates the end the hub recorded of the job `id` back by `days`. */
async function endedDaysAgo(id: string, days: number) {
  await using db = openDatabase(inject("databaseUrl"));
  await db
    .withSchema(DB_SCHEMA)
    .updateTable("usageRecord")
    .set((eb) => ({ recordedAt: plusDuration(eb.ref("recordedAt"), Duration.days(-days)) }))
    .where("jobId", "=", JobId(id))
    .execute();
}

async function hasEvents() {
  await using db = openDatabase(inject("databaseUrl"));
  const row = await db
    .withSchema(DB_SCHEMA)
    .selectFrom("jobEventChunk")
    .select("jobId")
    .executeTakeFirst();
  return row !== undefined;
}

async function stored(id: string) {
  await using db = openDatabase(inject("databaseUrl"));
  const tables = db.withSchema(DB_SCHEMA);
  const { input, archiveSha256 } = await tables
    .selectFrom("job")
    .select(["input", "archiveSha256"])
    .where("id", "=", JobId(id))
    .executeTakeFirstOrThrow();
  const rows = await tables
    .selectFrom("jobEventChunk")
    .select(["events", "startByte"])
    .where("jobId", "=", JobId(id))
    .execute();
  return {
    input,
    digest: archiveSha256 && `sha256:${archiveSha256.toString("hex")}`,
    rowsWithEvents: rows.filter((row) => row.events !== null).length,
    archivedParts: rows.filter((row) => row.startByte !== null).length,
  };
}

describe.skipIf(inject("hub") !== "workers")("a hub with a bucket", () => {
  beforeAll(async () => {
    await system.start();
    await system.startRunner();
  });
  afterAll(async () => {
    await system.stopRunner();
    await system.stop();
  });

  test("moves a closed job's input and events there, which read as before, until it is deleted", async () => {
    system.model.setResponses([
      callTool("bash", { command: "mkdir -p artifacts && printf Drawn. > artifacts/chart.txt" }),
      // Over 1 MiB, in characters of several bytes, and in a later report than the events before it, so
      // that the archive has more than one part.
      async () => {
        await vi.waitUntil(hasEvents, 10_000);
        return callTool("submit_output", { value: "图".repeat(360_000) });
      },
    ]);
    const client = await system.clientWithNewJobsKey();
    const given = "The figures to draw.";
    await uploadContent(client, given);
    const { id: batchId } = await client.batches.create({
      // The long output is priced.
      agent: { outputContract: { schema: { type: "string" } }, modelBudgetUsd: 10 },
    });
    const input = 'Dessine "l’été"\nen été.';
    const files = [{ path: "figures.txt", ...blobRef(given) }];
    const [added] = (
      await client.batches.addJobs({ id: batchId, jobs: [{ customId: "a", input, files }] })
    ).jobs;
    assert(added);
    const { id } = added.job;
    await untilStatus(client, id, "succeeded", 30_000);
    const job = await client.jobs.get({ id });
    const inputs = await client.jobs.inputs({ id });
    const readings = await everyReading(client, id);
    expect(inputs).toMatchObject({ input });
    expect(job).not.toHaveProperty("pruneAfter");

    // Older than a hub with a folder keeps jobs whole.
    await endedDaysAgo(id, 31);
    await runSweep();
    const { digest, ...rest } = await stored(id);
    assert(digest);
    expect(rest).toEqual({ input: null, rowsWithEvents: 0, archivedParts: expect.any(Number) });
    expect(rest.archivedParts).toBeGreaterThan(1);
    expect(await client.jobs.get({ id })).toEqual(job);
    expect(await client.jobs.inputs({ id })).toEqual(inputs);
    expect(await everyReading(client, id)).toEqual(readings);
    expect(readings[0]?.events.map((event) => event.id)).toEqual(
      readings[1]?.events.map((event) => event.id).toReversed(),
    );

    await runSweep();
    expect(await client.jobs.inputs({ id })).toEqual(inputs);
    const key = await fileKeyOf(digest);
    expect(await isStored(key)).toBe(true);
    await client.jobs.delete({ id });
    await runSweep();
    expect(await isStored(key)).toBe(false);
  }, 90_000);

  test("leaves a job that can still be resumed in the database", async () => {
    system.model.setResponses([providerError("No such model")]);
    const client = await system.clientWithNewJobsKey();
    const { id: batchId } = await client.batches.create({
      agent: { outputContract: { schema: { type: "string" } } },
    });
    const [added] = (
      await client.batches.addJobs({ id: batchId, jobs: [{ customId: "a", input: "Work." }] })
    ).jobs;
    assert(added);
    const { id } = added.job;
    await untilStatus(client, id, "failed");
    await runSweep();
    expect(await stored(id)).toMatchObject({ input: "Work.", digest: null });

    system.model.setResponses([callTool("submit_output", { value: "Done." })]);
    await client.jobs.resume({ id });
    // Its one job's failure paused the Batch.
    await client.batches.resume({ id: batchId });
    await untilStatus(client, id, "succeeded");
    await runSweep();
    expect(await stored(id)).toMatchObject({ input: null, rowsWithEvents: 0 });
    expect(await client.jobs.inputs({ id })).toMatchObject({ input: "Work." });
  }, 40_000);

  test("prunes an archived job where its operator set a retention", async () => {
    system.model.setResponses([callTool("submit_output", { value: "Done." })]);
    const client = await system.clientWithNewJobsKey();
    const { id: batchId } = await client.batches.create({
      agent: { outputContract: { schema: { type: "string" } } },
    });
    const [added] = (
      await client.batches.addJobs({ id: batchId, jobs: [{ customId: "a", input: "Work." }] })
    ).jobs;
    assert(added);
    const { id } = added.job;
    await untilStatus(client, id, "succeeded");
    await endedDaysAgo(id, 31);
    await runSweep();
    const { digest } = await stored(id);
    assert(digest);
    const key = await fileKeyOf(digest);

    await runSweep({ JOB_DATA_RETENTION_DAYS: "32" });
    expect(await client.jobs.inputs({ id })).toMatchObject({ input: "Work." });
    await runSweep({ JOB_DATA_RETENTION_DAYS: "30" });
    expect(await client.jobs.get({ id })).toMatchObject({
      output: "Done.",
      prunedAt: expect.any(Date),
    });
    await expect(client.jobs.inputs({ id })).rejects.toMatchObject({ code: "GONE" });
    await expect(client.jobs.events({ id })).rejects.toMatchObject({ code: "GONE" });
    expect(await isStored(key)).toBe(false);
  }, 40_000);
});

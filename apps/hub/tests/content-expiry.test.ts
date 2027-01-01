import { Duration } from "effect";
import { sql } from "kysely";
import { afterAll, assert, beforeAll, expect, inject, test } from "vite-plus/test";

import { DB_SCHEMA, openDatabase, plusDuration } from "../src/db/database.ts";
import { JobId } from "../src/db/types.ts";
import { blobRef, digestOf, runSweep, startSystem, untilStatus, uploadContent } from "./harness.ts";
import { callTool } from "./scripted-model.ts";

// The hub deletes what a finished job was given and left 30 days after it ended, and keeps its record.

const system = startSystem();

beforeAll(() => system.start());
afterAll(() => system.stop());

test("a finished job's content is deleted 30 days after its end, and its record still answers a repeated add", async () => {
  await system.startRunner();
  await using db = openDatabase(inject("databaseUrl"));
  /** Makes the job `id` as if it had happened `days` earlier, its upload holds too. */
  const age = async (id: string, days: number) => {
    const ago = Duration.days(-days);
    const tables = db.withSchema(DB_SCHEMA);
    await tables
      .updateTable("usageRecord")
      .set((eb) => ({ recordedAt: plusDuration(eb.ref("recordedAt"), ago) }))
      .where("jobId", "=", JobId(id))
      .execute();
    await tables
      .updateTable("job")
      .set((eb) => ({ createdAt: plusDuration(eb.ref("createdAt"), ago) }))
      .where("id", "=", JobId(id))
      .execute();
    await tables
      .updateTable("organizationBlob")
      .set((eb) => ({ expiresAt: plusDuration(eb.ref("expiresAt"), ago) }))
      .execute();
  };
  const isStored = async (content: string) => {
    const { rows } = await sql`
      select from ${sql.table(`${DB_SCHEMA}.blob`)}
      where 'sha256:' || encode(sha256, 'hex') = ${digestOf(content)}
    `.execute(db);
    return rows.length === 1;
  };
  try {
    system.model.setResponses([
      callTool("bash", { command: "mkdir -p artifacts && printf Drawn. > artifacts/chart.txt" }),
      callTool("submit_output", { value: "Done." }),
    ]);
    const client = await system.clientWithNewJobsKey();
    const given = "The figures to draw.";
    await uploadContent(client, given);
    const batch = await client.batches.create({
      agent: { outputContract: { schema: { type: "string" } } },
    });
    const add = {
      id: batch.id,
      jobs: [
        {
          customId: "chart",
          input: "Draw the chart.",
          files: [{ path: "figures.txt", ...blobRef(given) }],
        },
      ],
    };
    const [added] = (await client.batches.addJobs(add)).jobs;
    assert(added);
    const { id } = added.job;
    await untilStatus(client, id, "succeeded");

    await age(id, 29);
    await runSweep();
    const kept = await client.jobs.get({ id });
    expect(kept).toMatchObject({ output: "Done.", artifacts: [{ path: "chart.txt" }] });
    assert(kept.contentExpiresAt, "The job says no time at which its content goes");
    const daysLeft = (kept.contentExpiresAt.getTime() - Date.now()) / (24 * 60 * 60 * 1000);
    expect(daysLeft).toBeGreaterThan(0.9);
    expect(daysLeft).toBeLessThanOrEqual(1);

    await age(id, 2);
    await runSweep();
    const expired = await client.jobs.get({ id });
    expect(expired).toMatchObject({
      status: "succeeded",
      customId: "chart",
      endedAt: kept.endedAt,
      usage: kept.usage,
      contentExpiredAt: expect.any(Date),
    });
    for (const gone of ["output", "artifacts", "contentExpiresAt"]) {
      expect(expired).not.toHaveProperty(gone);
    }
    for (const read of [
      () => client.jobs.inputs({ id }),
      () => client.jobs.events({ id }),
      () => client.jobs.downloadInputFile({ id, path: "figures.txt" }),
      () => client.jobs.downloadArtifact({ id, path: "chart.txt" }),
    ]) {
      await expect(read()).rejects.toMatchObject({ code: "GONE" });
    }
    expect([await isStored(given), await isStored("Drawn.")]).toEqual([false, false]);

    // Its file is gone from the hub too, which a new job would be refused for.
    expect((await client.batches.addJobs(add)).jobs).toMatchObject([
      { created: false, job: { id } },
    ]);
    await client.jobs.delete({ id });
  } finally {
    await system.stopRunner();
  }
}, 40_000);

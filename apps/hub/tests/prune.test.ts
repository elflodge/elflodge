import { Duration } from "effect";
import { afterAll, assert, beforeAll, expect, inject, test } from "vite-plus/test";

import { DB_SCHEMA, openDatabase, plusDuration } from "../src/db/database.ts";
import { JobId } from "../src/db/types.ts";
import { blobRef, runSweep, startSystem, storedOf, untilStatus, uploadContent } from "./harness.ts";
import { callTool } from "./scripted-model.ts";

// A hub that keeps files in a folder, as the suite's Node hub does, deletes a finished job's input,
// files and events 30 days after it ended by default, and keeps the job with its output.

const system = startSystem();

beforeAll(() => system.start());
afterAll(() => system.stop());

test.skipIf(inject("hub") !== "node")(
  "a finished job is pruned 30 days after its end, and keeps its output and answers a repeated add",
  async () => {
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
        .updateTable("organizationBlob")
        .set((eb) => ({ expiresAt: plusDuration(eb.ref("expiresAt"), ago) }))
        .execute();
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
      assert(kept.pruneAfter, "The job does not say when it will be pruned");
      const daysLeft = (kept.pruneAfter.getTime() - Date.now()) / (24 * 60 * 60 * 1000);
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
        output: "Done.",
        prunedAt: expect.any(Date),
      });
      for (const gone of ["artifacts", "pruneAfter"]) {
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
      expect(await storedOf([given, "Drawn."])).toEqual([]);

      // Its file is gone from the hub too, which a new job would be refused for.
      expect((await client.batches.addJobs(add)).jobs).toMatchObject([
        { created: false, job: { id } },
      ]);
      await client.jobs.delete({ id });
    } finally {
      await system.stopRunner();
    }
  },
  40_000,
);

import { createHash } from "node:crypto";

import { JOB_FAILED, JOB_SUCCEEDED } from "contract";
import { afterAll, assert, beforeAll, expect, test } from "vite-plus/test";

import {
  blobRef,
  digestOf,
  type OneJob,
  protocolClient,
  startedJobReport,
  startSystem,
  submitJob,
  untilStatus,
} from "./harness.ts";
import { callTool, lastToolResult, SCRIPTED_MODELS } from "./scripted-model.ts";

// The files a job's agent leaves for the caller: its Runner uploads what is in the Workspace's
// `artifacts/` folder before it accepts the output, and callers download them once the job succeeded.

const system = startSystem();

beforeAll(() => system.start());
afterAll(() => system.stop());

const SUBMISSION = {
  input: "Draw the chart.",
  outputContract: { schema: { type: "string" } },
} satisfies OneJob;

/** Asks the hub for the job `id`'s artifact at `path`, as a program without the client does. */
async function download(key: string, id: string, path: string) {
  return await system.hub.fetch(`/jobs/${id}/artifacts/${path}`, { headers: { "x-api-key": key } });
}

test("files an agent leaves in artifacts/ are downloaded from its succeeded job, byte for byte", async () => {
  await system.startRunner();
  try {
    // Incompressible and larger than several of the hub's chunks.
    const script =
      "mkdir -p artifacts/charts && head -c 5000000 /dev/urandom > 'artifacts/charts/été 1.png' && touch artifacts/empty.txt && mkdir -p artifacts/repo/.git && echo main > artifacts/repo/.git/HEAD && ln -s charts artifacts/latest && sha256sum artifacts/charts/*.png";
    let digest = "";
    let refused = "";
    system.model.setResponses([
      callTool("bash", { command: script }),
      (context) => {
        digest = `sha256:${lastToolResult(context.messages).text.slice(0, 64)}`;
        return callTool("submit_output", { value: "Drawn." });
      },
      (context) => {
        refused = lastToolResult(context.messages).text;
        return callTool("bash", { command: "rm artifacts/latest" });
      },
      callTool("submit_output", { value: "Drawn again." }),
    ]);
    const key = await system.newJobsKey();
    const client = system.client({ "x-api-key": key });
    const { id } = await submitJob(client, SUBMISSION);
    await untilStatus(client, id, "succeeded");

    // What cannot be delivered is the agent's to correct before its output is accepted.
    expect(refused).toContain('"artifacts/latest" is a symbolic link');
    expect(await client.jobs.get({ id })).toMatchObject({
      output: "Drawn again.",
      artifacts: [
        { path: "charts/été 1.png", digest, sizeBytes: 5_000_000 },
        { path: "empty.txt", digest: digestOf(""), sizeBytes: 0 },
        { path: "repo/.git/HEAD", ...blobRef("main\n") },
      ],
    });
    const chart = await download(key, id, "charts/%C3%A9t%C3%A9%201.png");
    expect(chart.status).toBe(200);
    expect(chart.headers.get("content-disposition")).toMatch(/^attachment; filename=/);
    const bytes = Buffer.from(await chart.arrayBuffer());
    expect(`sha256:${createHash("sha256").update(bytes).digest("hex")}`).toBe(digest);
    const empty = await download(key, id, "empty.txt");
    expect([empty.status, await empty.text()]).toEqual([200, ""]);
    expect((await download(key, id, "missing.txt")).status).toBe(404);
  } finally {
    await system.stopRunner();
  }
}, 30_000);

test("only the job's own Runner uploads its artifacts, and callers see those its success lists", async () => {
  const key = await system.newJobsKey();
  const client = system.client({ "x-api-key": key });
  const connect = async () => {
    const { key: runnerKey, socket } = await system.connectRunner();
    return { socket, api: system.runnerClient({ "x-api-key": runnerKey }) };
  };
  const own = await connect();
  const other = await connect();
  try {
    const succeeding = await submitJob(client, SUBMISSION);
    const failing = await submitJob(client, SUBMISSION);
    const runner = protocolClient(own.socket);
    const { runs } = await runner.request(
      "sync",
      { held: [], free: 2, availableModels: SCRIPTED_MODELS },
      10_000,
    );
    const upload = ({ api }: typeof own, id: string, content: string) =>
      api.uploadArtifact({
        params: { id, path: "report.html" },
        headers: { "content-length": Buffer.byteLength(content) },
        body: new Blob([content]).stream(),
      });
    await expect(upload(other, succeeding.id, "Not its Runner.")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await upload(own, succeeding.id, "First draft.");
    expect(await upload(own, succeeding.id, "Final.")).toEqual(blobRef("Final."));
    await upload(own, failing.id, "Unfinished.");
    // Not the caller's while the job may still change them.
    expect((await download(key, succeeding.id, "report.html")).status).toBe(404);

    const end = async (id: string, record: { kind: string; data: object }) => {
      const run = runs.find(({ jobId }) => jobId === id);
      assert(run);
      const started = startedJobReport(run);
      const [opening] = started.events;
      assert(opening);
      const ended = { ...opening, id: opening.id + 1, record: { ...opening.record, ...record } };
      const { refused } = await runner.request(
        "report",
        {
          held: runs.map(({ jobId, runId }) => ({ jobId, runId })),
          free: 0,
          deleted: [],
          jobs: [{ ...started, events: [...started.events, ended] }],
        },
        10_000,
      );
      expect(refused).toEqual([]);
    };
    const timestamp = Date.now();
    await end(succeeding.id, {
      kind: JOB_SUCCEEDED,
      data: {
        timestamp,
        output: "Done.",
        artifacts: [{ path: "report.html", ...blobRef("Final.") }],
      },
    });
    await end(failing.id, { kind: JOB_FAILED, data: { timestamp, reason: "runTimedOut" } });

    expect(await client.jobs.get({ id: succeeding.id })).toMatchObject({
      status: "succeeded",
      artifacts: [{ path: "report.html", ...blobRef("Final.") }],
    });
    expect(await (await download(key, succeeding.id, "report.html")).text()).toBe("Final.");
    expect(await client.jobs.get({ id: failing.id })).not.toHaveProperty("artifacts");
    expect((await download(key, failing.id, "report.html")).status).toBe(404);
  } finally {
    own.socket.close();
    other.socket.close();
  }
});

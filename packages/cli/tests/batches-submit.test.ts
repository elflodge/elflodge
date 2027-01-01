import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { RequestListener, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { buffer } from "node:stream/consumers";

import { MAX_BODY_BYTES, MAX_JOBS_PER_REQUEST } from "contract";
import { expect, onTestFinished, test } from "vite-plus/test";
import * as z from "zod/mini";

import { runCli } from "./run-cli.ts";

const addSchema = z.object({
  jobs: z.array(
    z.object({
      customId: z.string(),
      input: z.optional(z.string()),
      files: z.optional(
        z.array(z.object({ path: z.string(), digest: z.string(), sizeBytes: z.int() })),
      ),
    }),
  ),
});
type AddedJob = z.infer<typeof addSchema>["jobs"][number];

const checkSchema = z.object({
  files: z.array(z.object({ digest: z.string(), sizeBytes: z.int() })),
});

function digestOf(content: string | Uint8Array) {
  return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

function answer(response: ServerResponse, body: unknown) {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

/** A Batch as the hub answers it, with `jobCounts`. */
function batchOf(id: string, jobCounts: Partial<Record<string, number>> = {}) {
  return {
    id,
    createdAt: new Date().toISOString(),
    status: "active",
    submitter: { kind: "key", id: "key-1", name: "jobs" },
    pausedBy: null,
    labels: {},
    breaker: { canary: 5, maxFailurePercent: 10 },
    jobCounts: {
      queued: 0,
      running: 0,
      paused: 0,
      succeeded: 0,
      failed: 0,
      cancelled: 0,
      ...jobCounts,
    },
    jobsWaitingForCanary: 0,
    statusUnknownJobs: 0,
    usage: { totalTokens: 0, cost: { totalUsd: 0 } },
    toolCalls: {},
  };
}

/** A job as the hub answers it, with `status` and whatever goes with it. */
function jobOf(id: string, customId: string, status: Record<string, unknown>) {
  return {
    id,
    customId,
    createdAt: new Date().toISOString(),
    startedAt: null,
    endedAt: null,
    usage: { totalTokens: 0, cost: { totalUsd: 0 } },
    lastReportedAt: null,
    ...status,
  };
}

/**
 * A hub answering `batches submit`: it holds the Blobs with the digests in `stored` and those
 * uploaded to it, keeps each upload's bytes and each add's jobs, creates one Batch under the ID
 * each creation gives, kept in `batchIds`, and answers
 * each job's read with `ended(customId)`, or with 503 when `jobsUnreadable`, every job having ended
 * by the Batch's read numbered `endedByRead`, the first unless given; it never answers a read of
 * the Batch when `stalled`, and refuses with 422 the add numbered `refusedAdd`, if given.
 * Each file in `artifacts`, by path, downloads from every job.
 * Before then, with `unknownBeforeEnd`, the hub cannot confirm any job's status.
 * `batchRead` resolves on the first read.
 */
function fakeHub(
  ended: (customId: string) => Record<string, unknown>,
  {
    stalled = false,
    jobsUnreadable = false,
    stored = [] as string[],
    endedByRead = 1,
    refusedAdd = 0,
    unknownBeforeEnd = false,
    artifacts = new Map<string, string>(),
  } = {},
) {
  // The ID the first creation gave; the hub creates one Batch.
  let batchId = "";
  const batchIds: string[] = [];
  const agents: unknown[] = [];
  const held = new Set(stored);
  const uploads: { digest: string; bytes: Uint8Array }[] = [];
  const adds: AddedJob[][] = [];
  const requestSizes: number[] = [];
  const ids = new Map<string, string>();
  const { promise: batchRead, resolve: readBatch } = Promise.withResolvers<void>();
  let batchReads = 0;
  const listener: RequestListener = async (request, response) => {
    const body = await buffer(request);
    const json = (): unknown => JSON.parse(body.toString());
    if (request.method === "POST" && request.url === "/blobs/check") {
      const { files } = z.parse(checkSchema, json());
      answer(response, {
        files: files.map((file) =>
          held.has(file.digest)
            ? { ...file, stored: true }
            : { ...file, stored: false, upload: { transfer: "put", url: `/blobs/${file.digest}` } },
        ),
      });
      return;
    }
    // The client escapes the digest's `:` in the path.
    const uploaded = decodeURIComponent(request.url ?? "").match(
      /^\/blobs\/(sha256:[0-9a-f]+)$/,
    )?.[1];
    if (request.method === "PUT" && uploaded !== undefined) {
      uploads.push({ digest: uploaded, bytes: new Uint8Array(body) });
      held.add(uploaded);
      answer(response, { digest: uploaded, sizeBytes: body.length });
      return;
    }
    const creation = request.url === "/batches";
    if (request.method === "POST" && creation) {
      const { id, agent } = z.parse(z.object({ id: z.string(), agent: z.unknown() }), json());
      batchIds.push(id);
      agents.push(agent);
      batchId ||= id;
    }
    if (request.method === "POST" && (creation || request.url === `/batches/${batchId}/jobs`)) {
      const { jobs } = z.parse(addSchema, json());
      if (adds.length + 1 === refusedAdd) {
        response.writeHead(422, { "content-type": "application/problem+json" });
        response.end(
          JSON.stringify({
            type: "about:blank",
            title: "Unprocessable Content",
            status: 422,
            errors: [
              { pointer: "/jobs/0/customId", detail: "Already used" },
              { pointer: "/jobs/0", detail: "Job refused" },
            ],
          }),
        );
        return;
      }
      requestSizes.push(body.length);
      adds.push(jobs);
      const batch = batchOf(batchId, { queued: ids.size + jobs.length });
      answer(response, {
        ...(creation ? batch : { batch }),
        jobs: jobs.map((job) => {
          const id = crypto.randomUUID();
          ids.set(id, job.customId);
          return { created: true, job: { id, customId: job.customId } };
        }),
      });
      return;
    }
    if (request.method === "GET" && request.url === `/batches/${batchId}`) {
      readBatch();
      if (stalled) return;
      if (++batchReads < endedByRead) {
        answer(response, {
          ...batchOf(batchId, { queued: ids.size }),
          statusUnknownJobs: unknownBeforeEnd ? ids.size : 0,
        });
        return;
      }
      const counts: Record<string, number> = {};
      for (const each of ids.values()) {
        const status = String(ended(each)["status"]);
        counts[status] = (counts[status] ?? 0) + 1;
      }
      answer(response, batchOf(batchId, counts));
      return;
    }
    const jobId = request.url?.match(/^\/jobs\/([^/]+)$/)?.[1];
    const customId = jobId === undefined ? undefined : ids.get(jobId);
    if (request.method === "GET" && jobId !== undefined && customId !== undefined) {
      if (jobsUnreadable) {
        response.writeHead(503).end();
        return;
      }
      answer(response, jobOf(jobId, customId, ended(customId)));
      return;
    }
    const artifact = decodeURIComponent(request.url ?? "").match(
      /^\/jobs\/[^/]+\/artifacts\/(.+)$/,
    )?.[1];
    const content = artifact === undefined ? undefined : artifacts.get(artifact);
    if (request.method === "GET" && content !== undefined) {
      response.writeHead(200, { "content-type": "application/octet-stream" }).end(content);
      return;
    }
    response.writeHead(404).end();
  };
  return { listener, uploads, adds, requestSizes, batchIds, agents, batchRead };
}

/** A new folder holding `files`, by path, and an Output schema. */
async function folderWith(files: Record<string, string | Uint8Array>) {
  const root = await mkdtemp(path.join(tmpdir(), "batches-submit-"));
  onTestFinished(() => rm(root, { recursive: true }));
  for (const [name, content] of Object.entries({ ...files, "schema.json": "{}" })) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), content);
  }
  return root;
}

function submit(
  hub: RequestListener,
  cwd: string,
  args: readonly string[],
  clockFrom?: Promise<unknown>,
) {
  return runCli(["batches", "submit", ...args, "--output-schema", "schema.json"], {
    hub,
    cwd,
    clockFrom,
  });
}

test("batches submit --each makes a job of each file and folder, named by its path, and uploads only the Blobs the hub lacks, each once", async () => {
  const photo = new Uint8Array([0xff, 0xd8, 0x00, 0x80]);
  const cwd = await folderWith({
    "invoices/a.pdf": "same",
    "invoices/b.pdf": "same",
    "invoices/c.pdf": "held",
    "claim/form.txt": "form",
    "claim/photos/front.jpg": photo,
    "claim/.DS_Store": "hidden",
    "claim/.git/HEAD": "hidden",
    ".env": "hidden",
  });
  const hub = fakeHub(() => ({ status: "succeeded", output: {} }), {
    stored: [digestOf("held")],
  });

  const { exitCode, stderr } = await submit(hub.listener, cwd, [
    "--each",
    "./invoices/a.pdf",
    "invoices/b.pdf",
    "invoices//c.pdf",
    "claim/",
    ".env",
  ]);

  expect(exitCode).toBe(0);
  // The Batch's ID the command made is shown only when it stops early.
  expect(hub.batchIds).toHaveLength(1);
  expect(stderr).not.toContain(hub.batchIds[0]);
  expect(hub.adds.flat()).toEqual([
    {
      customId: "invoices/a.pdf",
      files: [{ path: "a.pdf", digest: digestOf("same"), sizeBytes: 4 }],
    },
    {
      customId: "invoices/b.pdf",
      files: [{ path: "b.pdf", digest: digestOf("same"), sizeBytes: 4 }],
    },
    {
      customId: "invoices/c.pdf",
      files: [{ path: "c.pdf", digest: digestOf("held"), sizeBytes: 4 }],
    },
    {
      customId: "claim",
      files: [
        { path: "form.txt", digest: digestOf("form"), sizeBytes: 4 },
        { path: "photos/front.jpg", digest: digestOf(photo), sizeBytes: 4 },
      ],
    },
  ]);
  expect(hub.uploads.toSorted((a, b) => a.digest.localeCompare(b.digest))).toEqual(
    [
      { digest: digestOf("same"), bytes: new TextEncoder().encode("same") },
      { digest: digestOf("form"), bytes: new TextEncoder().encode("form") },
      { digest: digestOf(photo), bytes: photo },
    ].toSorted((a, b) => a.digest.localeCompare(b.digest)),
  );
});

// The jobs added before the refusal are queued under the made ID, which a rerun needs to carry on
// rather than make a second Batch.
test.each([true, false])(
  "a refused add prints the recovery ID and adds job numbers on a terminal (isTTY %s)",
  async (isTTY) => {
    const tty = process.stderr.isTTY;
    process.stderr.isTTY = isTTY;
    onTestFinished(() => {
      process.stderr.isTTY = tty;
    });
    const lines = Array.from({ length: MAX_JOBS_PER_REQUEST + 1 }, (_, index) =>
      JSON.stringify({ customId: `posting-${index}`, input: `Posting ${index}.` }),
    );
    const cwd = await folderWith({ "jobs.jsonl": `${lines.join("\n")}\n` });
    const hub = fakeHub(() => ({ status: "succeeded", output: {} }), { refusedAdd: 2 });

    const { exitCode, stderr } = await submit(hub.listener, cwd, ["jobs.jsonl"]);

    expect(exitCode).toBe(1);
    expect(hub.adds.map((jobs) => jobs.length)).toEqual([MAX_JOBS_PER_REQUEST]);
    expect(stderr).toContain(`--id ${hub.batchIds[0]}`);
    const refused = `job ${MAX_JOBS_PER_REQUEST + 1}:`;
    if (isTTY) {
      expect(stderr).toContain(`${refused} /customId: Already used\n${refused} Job refused`);
    } else {
      expect(stderr).not.toContain(refused);
      expect(JSON.parse(stderr.split("\n").slice(1).join("\n"))).toMatchObject({
        status: 422,
        errors: [{ pointer: "/jobs/0/customId" }, { pointer: "/jobs/0" }],
      });
    }
  },
);

test(`batches submit adds the jobs of a JSONL file in its order, at most ${MAX_JOBS_PER_REQUEST} at a time`, async () => {
  const lines = Array.from({ length: MAX_JOBS_PER_REQUEST + 1 }, (_, index) =>
    JSON.stringify({ customId: `posting-${index}`, input: `Posting ${index}.` }),
  );
  const cwd = await folderWith({ "jobs.jsonl": `${lines.join("\n")}\n` });
  const hub = fakeHub(() => ({ status: "succeeded", output: {} }));

  const { exitCode } = await submit(hub.listener, cwd, ["jobs.jsonl"]);

  expect(exitCode).toBe(0);
  expect(hub.adds.map((jobs) => jobs.length)).toEqual([MAX_JOBS_PER_REQUEST, 1]);
  expect(hub.adds.flat().map((job) => job.customId)).toEqual(
    lines.map((_, index) => `posting-${index}`),
  );
});

test.each([0, 1])(
  "batches submit splits only when the encoded create exceeds 16 MiB (extra bytes: %i)",
  async (extra) => {
    const id = "byte-limit";
    const agent = { outputContract: { schema: {} } };
    const jobs = [
      { customId: "one", input: '界"'.repeat(1_000_000), labels: {}, files: [] },
      { customId: "two", input: "", labels: {}, files: [] },
    ];
    const remaining = MAX_BODY_BYTES - Buffer.byteLength(JSON.stringify({ id, agent, jobs }));
    const lines = jobs.map((job) =>
      JSON.stringify({ ...job, input: job.input || "a".repeat(remaining + extra) }),
    );
    const cwd = await folderWith({ "jobs.jsonl": lines.join("\n") });
    const hub = fakeHub(() => ({ status: "succeeded", output: {} }));

    const result = await submit(hub.listener, cwd, ["jobs.jsonl", "--id", id]);

    expect(result.exitCode, result.stderr).toBe(0);
    expect(hub.adds.map((group) => group.map((job) => job.customId))).toEqual(
      extra === 0 ? [["one", "two"]] : [["one"], ["two"]],
    );
    if (extra === 0) expect(hub.requestSizes).toEqual([MAX_BODY_BYTES]);
    else expect(Math.max(...hub.requestSizes)).toBeLessThanOrEqual(MAX_BODY_BYTES);
  },
);

test("batches submit names the model its flags give, whole or not at all", async () => {
  const cwd = await folderWith({ "jobs.jsonl": JSON.stringify({ customId: "one", input: "1" }) });
  const hub = fakeHub(() => ({ status: "succeeded", output: {} }));
  const model = ["--model", "openrouter/free"];
  const halfNamed = await submit(hub.listener, cwd, ["jobs.jsonl", ...model]);
  expect(halfNamed.exitCode).toBe(1);
  expect(halfNamed.stderr).toContain("--provider and --model together");
  expect(hub.agents).toEqual([]);

  const flags = ["--provider", "openrouter", ...model, "--thinking", "low"];
  expect((await submit(hub.listener, cwd, ["jobs.jsonl", ...flags])).exitCode).toBe(0);
  expect((await submit(hub.listener, cwd, ["jobs.jsonl"])).exitCode).toBe(0);
  expect(hub.agents).toEqual([
    {
      model: { provider: "openrouter", modelId: "openrouter/free" },
      thinkingLevel: "low",
      outputContract: { schema: {} },
    },
    { outputContract: { schema: {} } },
  ]);
});

test("batches submit refuses an agent and first job that exceed the create limit together before creating anything", async () => {
  const cwd = await folderWith({
    "jobs.jsonl": JSON.stringify({ customId: "one", input: "a".repeat(MAX_BODY_BYTES - 100) }),
  });
  const hub = fakeHub(() => ({ status: "succeeded", output: {} }));
  const result = await submit(hub.listener, cwd, ["jobs.jsonl", "--instructions", "a".repeat(200)]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("agent and first job exceed the request size limit");
  expect(hub.batchIds).toEqual([]);
});

// Root reads any folder, so the refusal shows only for another user.
test.skipIf(process.getuid?.() === 0)(
  "batches submit --each refuses a folder whose tree it cannot read before sending anything",
  async () => {
    const cwd = await folderWith({ "claim/form.txt": "form", "claim/2024/scan.txt": "scan" });
    const locked = path.join(cwd, "claim/2024");
    await chmod(locked, 0o000);
    const hub = fakeHub(() => ({ status: "succeeded", output: {} }));

    const refused = await submit(hub.listener, cwd, ["--each", "claim"]).finally(() =>
      chmod(locked, 0o755),
    );

    expect(refused).toMatchObject({
      exitCode: 1,
      stderr: expect.stringContaining("claim/2024 cannot be read"),
    });
    expect(hub.adds).toEqual([]);
  },
);

test("batches submit run again with its --id sends the same jobs, so the hub adds only those it lacks", async () => {
  const cwd = await folderWith({ "a.pdf": "a", "claim/form.txt": "form" });
  const hub = fakeHub(() => ({ status: "succeeded", output: {} }));
  const args = ["--each", "a.pdf", "claim", "--id", "march"];

  expect((await submit(hub.listener, cwd, args)).exitCode).toBe(0);
  expect((await submit(hub.listener, cwd, args)).exitCode).toBe(0);

  expect(hub.batchIds).toEqual(["march", "march"]);
  expect(hub.adds).toHaveLength(2);
  expect(hub.adds[1]).toEqual(hub.adds[0]);
});

test("batches submit --wait --output-dir saves each job's line in order, those that succeeded apart from the rest, and the files its agent left, prints the Batch and exits 1 when one failed", async () => {
  const cwd = await folderWith({ "a.pdf": "a", "b.pdf": "b", "c.pdf": "c" });
  const failure = { reason: "noOutput", message: "The agent stopped without an output" };
  const artifacts = new Map([["charts/total.svg", "<svg/>"]]);
  const left = [{ path: "charts/total.svg", digest: digestOf("<svg/>"), sizeBytes: 6 }];
  // The jobs are still queued at the first read, so the wait reads again.
  const hub = fakeHub(
    (customId) =>
      customId === "b.pdf"
        ? { status: "failed", failure }
        : {
            status: "succeeded",
            output: { total: customId },
            artifacts: customId === "a.pdf" ? left : [],
          },
    { endedByRead: 2, artifacts },
  );
  const args = ["--each", "a.pdf", "b.pdf", "c.pdf", "--wait", "--output-dir", "outputs"];

  const { exitCode, stdout } = await submit(hub.listener, cwd, args);

  expect(exitCode).toBe(1);
  expect(JSON.parse(stdout)).toMatchObject({ jobCounts: { succeeded: 2, failed: 1 } });
  const lines = async (name: string) =>
    (await readFile(path.join(cwd, "outputs", name), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const id = expect.any(String);
  expect(await lines("output.jsonl")).toEqual([
    { customId: "a.pdf", id, status: "succeeded", output: { total: "a.pdf" }, artifacts: left },
    { customId: "c.pdf", id, status: "succeeded", output: { total: "c.pdf" } },
  ]);
  expect(await lines("error.jsonl")).toEqual([
    { customId: "b.pdf", id, status: "failed", failure },
  ]);
  const [first] = await lines("output.jsonl");
  expect(
    await readFile(path.join(cwd, "outputs/artifacts", first.id, "charts/total.svg"), "utf8"),
  ).toBe("<svg/>");
});

test("batches submit --wait keeps waiting while its jobs' status is unknown, and says so on stderr", async () => {
  const cwd = await folderWith({ "a.pdf": "a" });
  const hub = fakeHub(() => ({ status: "succeeded", output: 1 }), {
    endedByRead: 2,
    unknownBeforeEnd: true,
  });

  const { exitCode, stderr } = await submit(hub.listener, cwd, ["--each", "a.pdf", "--wait"]);

  expect(exitCode).toBe(0);
  expect(stderr).toContain("The status of some of the Batch's jobs is unknown");
  expect(stderr).toContain("Every job's status is known again.");
});

test("batches submit --wait --output-dir exits 1 when the hub has deleted what a job left, and lists it in error.jsonl", async () => {
  const cwd = await folderWith({ "a.pdf": "a", "b.pdf": "b" });
  const contentExpiredAt = new Date("2026-12-01T00:00:00Z");
  const hub = fakeHub((customId) =>
    customId === "a.pdf"
      ? { status: "succeeded", contentExpiredAt }
      : { status: "succeeded", output: "b" },
  );
  const args = ["--each", "a.pdf", "b.pdf", "--wait", "--output-dir", "outputs"];

  const { exitCode, stderr } = await submit(hub.listener, cwd, args);

  expect(exitCode).toBe(1);
  expect(stderr).toContain("deleted what 1 of 2 jobs left");
  const line = async (name: string) =>
    JSON.parse(await readFile(path.join(cwd, "outputs", name), "utf8"));
  expect(await line("output.jsonl")).toMatchObject({ customId: "b.pdf", output: "b" });
  expect(await line("error.jsonl")).toMatchObject({
    customId: "a.pdf",
    contentExpiredAt: contentExpiredAt.toISOString(),
  });
});

test("batches submit --wait --output-dir prints the Batch even when its jobs' lines cannot be saved, and exits 1", async () => {
  const cwd = await folderWith({ "a.pdf": "a" });
  const hub = fakeHub(() => ({ status: "succeeded", output: {} }), { jobsUnreadable: true });

  const { exitCode, stdout } = await submit(hub.listener, cwd, [
    "--each",
    "a.pdf",
    "--wait",
    "--output-dir",
    "outputs",
  ]);

  expect(exitCode).toBe(1);
  expect(JSON.parse(stdout)).toMatchObject({ jobCounts: { succeeded: 1 } });
});

test("batches submit --output-dir refuses a folder already holding a result file before sending anything", async () => {
  const cwd = await folderWith({ "a.pdf": "a", "outputs/error.jsonl": "" });
  const hub = fakeHub(() => ({ status: "succeeded", output: {} }));

  const refused = await submit(hub.listener, cwd, [
    "--each",
    "a.pdf",
    "--wait",
    "--output-dir",
    "outputs",
  ]);

  expect(refused).toMatchObject({
    exitCode: 1,
    stderr: expect.stringContaining(`${path.join("outputs", "error.jsonl")} already exists`),
  });
  expect(hub.uploads).toEqual([]);
  expect(hub.adds).toEqual([]);
});

test("batches submit --wait-timeout ends the command when it passes, with 124, even while a read hangs, and shows the Batch's ID it made to wait again", async () => {
  const cwd = await folderWith({ "a.pdf": "a" });
  const hub = fakeHub(() => ({ status: "succeeded", output: {} }), { stalled: true });

  // The clock runs once the Batch's read hangs.
  const { exitCode, stderr } = await submit(
    hub.listener,
    cwd,
    ["--each", "a.pdf", "--wait", "--wait-timeout", "1s"],
    hub.batchRead,
  );

  expect(exitCode).toBe(124);
  expect(stderr).toContain("Stopped waiting after 1s; the Batch carries on.");
  expect(stderr).not.toContain("Stopped waiting; the Batch carries on.");
  expect(stderr).toContain(`run this command again with --id ${hub.batchIds[0]}`);
});

// `ms` reads a number without a unit as milliseconds, so one meant as seconds is refused rather than
// waiting a thousandth as long.
test("batches submit refuses a --wait-timeout without a unit before sending anything", async () => {
  const cwd = await folderWith({ "a.pdf": "a" });
  const hub = fakeHub(() => ({ status: "succeeded", output: {} }));

  const refused = await submit(hub.listener, cwd, [
    "--each",
    "a.pdf",
    "--wait",
    "--wait-timeout",
    "1800",
  ]);

  expect(refused.exitCode).not.toBe(0);
  expect(refused.stderr).toContain("A duration needs a unit, such as 30m or 1.5h");
  expect(hub.adds).toEqual([]);
});

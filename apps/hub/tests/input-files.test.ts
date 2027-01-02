import { readFile } from "node:fs/promises";
import path from "node:path";

import { getOpenAPIMeta } from "@orpc/openapi";
import { apiContract } from "contract";
import { Effect } from "effect";
import { sql } from "kysely";
import { afterAll, assert, beforeAll, expect, inject, test } from "vite-plus/test";

import { DB_SCHEMA, openDatabase } from "../src/db/database.ts";
import { FileStore } from "../src/file-store.ts";
import { requestProblemsFromIssues } from "../src/problem-details.ts";
import {
  problemResponse,
  blobRef,
  digestOf,
  fileKeyOf,
  type OneJob,
  protocolClient,
  startSystem,
  runSweep,
  storedOf,
  submitJob,
  uploadContent,
  untilStatus,
  withFiles,
} from "./harness.ts";
import { reply, SCRIPTED_MODEL, SCRIPTED_MODELS } from "./scripted-model.ts";

// A job's Input files reach its Runner apart from the hub's answers, which name them only: the
// Runner the job is placed on downloads each and puts it in the Workspace's
// `inputs/` folder before the agent starts.

const system = startSystem();

beforeAll(() => system.start());
afterAll(() => system.stop());

/** The content of a file that `download` answers with. */
async function contentOf(download: Promise<{ body: Blob | ReadableStream<Uint8Array> }>) {
  return await new Response((await download).body).text();
}

const SUBMISSION = {
  input: "Read the report.",
  outputContract: { schema: {} },
} satisfies OneJob;

/** An Input file at `path` holding `content`. */
function fileAt(filePath: string, content: string | Uint8Array) {
  return { path: filePath, content };
}

/** Text that crosses in many pieces, with characters of several bytes. */
const LARGE = "Grüße, 世界! ".repeat(150_000);

/** Ends every upload hold now, as seven days passing would. */
async function expireUploads() {
  await using db = openDatabase(inject("databaseUrl"));
  await sql`update ${sql.table(`${DB_SCHEMA}.organizationBlob`)} set "expiresAt" = now()`.execute(
    db,
  );
}

/** Whether the hub's file store has a file under `key`. */
function isStored(key: string) {
  return withFiles(
    FileStore.use((files) => files.get(key)).pipe(
      Effect.flatMap((body) => Effect.promise(() => body.cancel())),
      Effect.as(true),
      Effect.catchCause(() => Effect.succeed(false)),
    ),
  );
}

/** A Runner's side of the protocol on a socket the test opens itself. */
async function connectProtocolRunner() {
  const { key, socket } = await system.connectRunner();
  const runner = protocolClient(socket);
  return { runner, api: system.runnerClient({ "x-api-key": key }), close: () => socket.close() };
}

test("a sync names a job's Input files, and only the Runner the job is placed on downloads them", async () => {
  const client = await system.clientWithNewJobsKey();
  const { id } = await submitJob(client, {
    ...SUBMISSION,
    files: [fileAt("report.txt", LARGE), fileAt("empty.txt", "")],
  });
  const placed = await connectProtocolRunner();
  const other = await connectProtocolRunner();
  try {
    const { runs } = await placed.runner.request(
      "sync",
      { held: [], free: 1, availableModels: SCRIPTED_MODELS },
      10_000,
    );

    const listed = runs.find((run) => run.jobId === id)?.job?.files;
    expect(listed).toEqual(
      expect.arrayContaining([
        {
          path: "report.txt",
          digest: digestOf(LARGE),
          originalSizeBytes: Buffer.byteLength(LARGE),
        },
        {
          path: "empty.txt",
          digest: digestOf(""),
          originalSizeBytes: 0,
        },
      ]),
    );
    const file = { id, path: "report.txt" };
    expect(await contentOf(placed.api.downloadInputFile(file))).toBe(LARGE);
    expect(await contentOf(placed.api.downloadInputFile({ id, path: "empty.txt" }))).toBe("");
    await expect(placed.api.downloadInputFile({ id, path: "missing.txt" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(other.api.downloadInputFile(file)).rejects.toMatchObject({ code: "NOT_FOUND" });
  } finally {
    placed.close();
    other.close();
  }
});

test("content uploaded once is served to every job of an add that names it", async () => {
  const client = await system.clientWithNewJobsKey();
  const shared = "Shared across the add.";
  const batch = await client.batches.create({
    agent: { outputContract: { schema: { type: "string" } } },
    breaker: false,
  });
  const contents = (index: number) => ({
    "own.txt": index === 0 ? `${LARGE}First job.` : `File for job ${index}.`,
    "copy.txt": shared,
    "notes/empty.txt": "",
  });
  // Each content uploaded once, however many jobs name it.
  const refs = new Map<string, { digest: string; sizeBytes: number }>();
  for (const content of new Set(
    Array.from({ length: 100 }, (_, i) => Object.values(contents(i))).flat(),
  )) {
    refs.set(content, await uploadContent(client, content));
  }
  const jobs = Array.from({ length: 100 }, (_, index) => ({
    customId: `files-${index}`,
    input: "Read the files.",
    files: Object.entries(contents(index)).map(([filePath, content]) => {
      const ref = refs.get(content);
      assert(ref);
      return { path: filePath, ...ref };
    }),
  }));
  const added = await client.batches.addJobs({ id: batch.id, jobs });
  expect(added.jobs).toHaveLength(jobs.length);
  expect(added.jobs.every(({ created }) => created)).toBe(true);
  const placed = await connectProtocolRunner();
  try {
    const { runs } = await placed.runner.request(
      "sync",
      { held: [], free: jobs.length, availableModels: SCRIPTED_MODELS },
      10_000,
    );
    for (const index of jobs.keys()) {
      const addedJob = added.jobs[index];
      assert(addedJob);
      const id = addedJob.job.id;
      const listed = runs.find((run) => run.jobId === id)?.job?.files;
      assert(listed);
      const expected = contents(index);
      // Reading every job's files takes seconds; the first, a middle and the last job show each job
      // is served the content it names, the large file included.
      const downloads = [0, Math.floor(jobs.length / 2), jobs.length - 1].includes(index);
      expect(listed.map((file) => file.path).toSorted()).toEqual(Object.keys(expected).toSorted());
      for (const [filePath, content] of Object.entries(expected)) {
        const file = listed.find((entry) => entry.path === filePath);
        assert(file);
        expect(file).toMatchObject({
          digest: digestOf(content),
          originalSizeBytes: Buffer.byteLength(content),
        });
        if (!downloads) continue;
        expect(await contentOf(placed.api.downloadInputFile({ id, path: filePath }))).toBe(content);
      }
    }
  } finally {
    await client.batches.cancel({ id: batch.id });
    placed.close();
  }
}, 30_000);

test("a check answers which content the Organization holds, and where to upload the rest", async () => {
  const client = await system.clientWithNewJobsKey();
  const kept = "Kept by a job.";
  const lapsed = "Held by its upload alone.";
  const keptRef = blobRef(kept);
  const lapsedRef = blobRef(lapsed);
  const { files } = await client.blobs.check({ files: [keptRef, lapsedRef] });
  expect(files).toEqual([
    {
      ...keptRef,
      stored: false,
      upload: { transfer: "put", url: `/blobs/${keptRef.digest}` },
    },
    {
      ...lapsedRef,
      stored: false,
      upload: { transfer: "put", url: `/blobs/${lapsedRef.digest}` },
    },
  ]);

  const job = await submitJob(client, { ...SUBMISSION, files: [fileAt("kept.txt", kept)] });
  await uploadContent(client, lapsed);
  expect((await client.blobs.check({ files: [keptRef, lapsedRef] })).files).toMatchObject([
    { stored: true },
    { stored: true },
  ]);
  await expect(
    client.blobs.check({ files: [{ ...keptRef, sizeBytes: keptRef.sizeBytes + 1 }] }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });

  // Seven days on, a job still holds its files' content, and an upload alone no longer does.
  await expireUploads();
  expect((await client.blobs.check({ files: [keptRef, lapsedRef] })).files).toMatchObject([
    { stored: true },
    { stored: false },
  ]);
  await client.jobs.cancel({ id: job.id });
});

test("a streaming upload without its byte count names the required header", async () => {
  const request = {
    method: "PUT",
    headers: { "x-api-key": await system.newJobsKey(), "content-type": "application/octet-stream" },
    body: new Blob(["file"]).stream(),
    duplex: "half",
  };
  const response = await system.hub.fetch("/blobs/" + digestOf("file"), request);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ errors: [{ header: "content-length" }] });
});

test("an upload refusal can locate its digest while its raw bytes have no JSON Pointer", () => {
  const route = getOpenAPIMeta(apiContract.blobs.upload);
  assert.isDefined(route);
  expect(
    requestProblemsFromIssues(route, [
      { path: ["params", "digest"], message: "Different digest" },
      { path: ["body"], message: "Different byte count" },
    ]),
  ).toEqual([
    { parameter: "digest", detail: "Different digest" },
    { detail: "Different byte count" },
  ]);
});

test("an upload whose bytes are not those its digest names stores nothing", async () => {
  const client = await system.clientWithNewJobsKey();
  const claimed = "What the caller meant to send.";
  await expect(
    client.blobs.upload({
      params: { digest: digestOf(claimed) },
      headers: { "content-length": 4 },
      body: new Blob(["else"]).stream(),
    }),
  ).rejects.toMatchObject({
    cause: problemResponse({
      status: 400,
      detail: expect.stringContaining(digestOf("else")),
      errors: [{ parameter: "digest" }],
    }),
  });
  expect(await storedOf([claimed, "else"])).toEqual([]);
  await expect(
    client.batches.addJobs({
      id: (await client.batches.create({ agent: { outputContract: SUBMISSION.outputContract } }))
        .id,
      jobs: [{ customId: "a", files: [{ path: "a.txt", ...blobRef(claimed) }] }],
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

test("a caller reads back what a job was given, and a browser is shown only files that cannot act as a member", async () => {
  const key = await system.newJobsKey();
  const client = system.client({ "x-api-key": key });
  const page = "<script>alert(1)</script>";
  // Bytes that are not UTF-8, in a file larger than one read from either store.
  const binary = new Uint8Array(2_500_000).map((_, index) => (index * 31) % 256);
  const contents = { "claims/façade #2.PDF": binary, "drawing.svg": page, "page.html": page };
  const { id, batchId } = await submitJob(client, {
    ...SUBMISSION,
    instructions: "Sum it up.",
    runTimeoutSeconds: 60,
    modelBudgetUsd: 0.5,
    files: Object.entries(contents).map(([name, content]) => fileAt(name, content)),
  });

  expect(await client.batches.agent({ id: batchId })).toEqual({
    instructions: "Sum it up.",
    model: SCRIPTED_MODEL,
    thinkingLevel: "off",
    outputContract: SUBMISSION.outputContract,
    runTimeoutSeconds: 60,
    modelBudgetUsd: 0.5,
  });
  expect(await client.jobs.inputs({ id })).toEqual({
    input: SUBMISSION.input,
    files: [
      { path: "claims/façade #2.PDF", ...blobRef(binary), inlineMediaType: "application/pdf" },
      { path: "drawing.svg", ...blobRef(page) },
      { path: "page.html", ...blobRef(page), inlineMediaType: "text/plain; charset=utf-8" },
    ],
  });

  // What was left out reads as left out, so an agent read back creates another Batch.
  const { id: bare } = await client.batches.create({
    agent: { outputContract: SUBMISSION.outputContract },
  });
  const agent = await client.batches.agent({ id: bare });
  await client.batches.create({ agent });

  const open = async (name: string) =>
    await system.hub.fetch(
      `/jobs/${id}/inputs/${name.split("/").map(encodeURIComponent).join("/")}`,
      {
        headers: { "x-api-key": key },
      },
    );
  const served = await Promise.all(
    Object.keys(contents).map(async (name) => {
      const response = await open(name);
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
      expect(response.headers.has("strict-transport-security")).toBe(false);
      // The length a browser shows a download's progress by, which compressed text goes without.
      if (name.endsWith(".PDF")) {
        expect(response.headers.get("content-length")).toBe(String(binary.length));
      }
      return [
        response.headers.get("content-type"),
        response.headers.get("content-disposition")?.split(";")[0],
        digestOf(new Uint8Array(await response.arrayBuffer())),
      ];
    }),
  );
  expect(served).toEqual([
    ["application/pdf", "inline", digestOf(binary)],
    ["application/octet-stream", "attachment", digestOf(page)],
    ["text/plain; charset=utf-8", "inline", digestOf(page)],
  ]);
  expect((await open("missing.txt")).status).toBe(404);

  await client.jobs.cancel({ id });
  await client.jobs.delete({ id });
  await expect(client.jobs.inputs({ id })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect((await open("page.html")).status).toBe(404);
});

test("deleting a job keeps its files' content while an upload holds it, and the sweep deletes what nothing holds", async () => {
  const client = await system.clientWithNewJobsKey();
  const shared = "Shared between both jobs.";
  const own = "Only the first job's.";
  const first = await submitJob(client, {
    ...SUBMISSION,
    files: [fileAt("shared.txt", shared), fileAt("own.txt", own)],
  });
  const second = await submitJob(client, { ...SUBMISSION, files: [fileAt("copy.txt", shared)] });

  // Jobs never sent to a Runner end at once when cancelled.
  await client.jobs.cancel({ id: first.id });
  await client.jobs.delete({ id: first.id });
  expect(await storedOf([shared, own])).toEqual([shared, own]);

  // Once the uploads no longer hold it, a deletion takes the content no other job uses with it,
  // and the sweep takes the rest.
  await expireUploads();
  await client.jobs.cancel({ id: second.id });
  await client.jobs.delete({ id: second.id });
  expect(await storedOf([shared, own])).toEqual([own]);
  await runSweep();
  expect(await storedOf([shared, own])).toEqual([]);
});

test("the sweep deletes the files of uploads never published once they expire, and of deleted content", async () => {
  await using db = openDatabase(inject("databaseUrl"));
  const upload = sql.table(`${DB_SCHEMA}.upload`);
  const client = await system.clientWithNewJobsKey();
  const { digest } = await uploadContent(client, "Held by its upload until that lapses.");
  const deleted = await fileKeyOf(digest);
  // As requests cut off after their files were stored leave them.
  const cutOff = async (age: string) => {
    const id = crypto.randomUUID();
    await sql`
      insert into ${upload} (id, sha256, "expiresAt")
      values (${id}, null, now() + ${age}::interval)
    `.execute(db);
    const key = `blobs/${id}`;
    await withFiles(FileStore.use((files) => files.put(key, 4, new Blob(["left"]).stream())));
    return key;
  };
  const expired = await cutOff("-1 second");
  const recent = await cutOff("1 hour");

  await expireUploads();
  await runSweep();
  expect(await Promise.all([deleted, expired, recent].map(isStored))).toEqual([false, false, true]);
  const { rows } = await sql<{ key: string }>`
    select 'blobs/' || id as key from ${upload} where sha256 is null
  `.execute(db);
  const keys = rows.map(({ key }) => key);
  expect(keys).toContain(recent);
  expect(keys).not.toContain(expired);
  expect(keys).not.toContain(deleted);
});

test("the Runner puts a job's Input files in its Workspace as they were submitted, at their paths, and the job needs no input", async () => {
  // The job fails, as the Workspace of one that succeeds is removed.
  system.model.setResponses([reply("Read them all.")]);
  const client = await system.clientWithNewJobsKey();
  // Bytes that are not UTF-8, at a path of folders and characters of several bytes.
  const binary = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0xfe, 0x80]);
  await system.startRunner();
  try {
    const { id } = await submitJob(client, {
      outputContract: SUBMISSION.outputContract,
      files: [
        fileAt("report.txt", LARGE),
        fileAt("empty.txt", ""),
        fileAt("claims/42/façade.pdf", binary),
      ],
    });
    await untilStatus(client, id, "failed");
    expect(await client.jobs.get({ id })).toMatchObject({ failure: { reason: "noOutput" } });

    const inputs = path.join(system.workspace(id), "inputs");
    expect(await readFile(path.join(inputs, "report.txt"), "utf8")).toBe(LARGE);
    expect(await readFile(path.join(inputs, "empty.txt"), "utf8")).toBe("");
    expect(new Uint8Array(await readFile(path.join(inputs, "claims/42/façade.pdf")))).toEqual(
      binary,
    );
  } finally {
    await system.stopRunner();
  }
}, 20_000);

test("a job whose Input file does not arrive as it was listed fails, naming the file", async () => {
  const client = await system.clientWithNewJobsKey();
  const { id } = await submitJob(client, {
    ...SUBMISSION,
    files: [fileAt("broken.txt", "Will not survive.")],
  });
  // Damaged where the hub keeps it, before any Runner downloads it.
  const key = await fileKeyOf(digestOf("Will not survive."));
  await withFiles(
    FileStore.use((files) =>
      Effect.andThen(
        files.delete(key),
        files.put(key, 17, new Blob(["Did not survive.."]).stream()),
      ),
    ),
  );
  await system.startRunner();
  try {
    await expect
      .poll(async () => (await client.jobs.get({ id })).status, { timeout: 15_000 })
      .toBe("failed");
    expect(await client.jobs.get({ id })).toMatchObject({
      failure: {
        reason: "runFaulted",
        message: expect.stringContaining("Downloading the Input file broken.txt failed"),
      },
    });
  } finally {
    await system.stopRunner();
  }
}, 20_000);

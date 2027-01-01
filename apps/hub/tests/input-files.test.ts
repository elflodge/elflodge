import { readFile } from "node:fs/promises";
import path from "node:path";
import { zstdDecompressSync } from "node:zlib";

import { getOpenAPIMeta } from "@orpc/openapi";
import { apiContract } from "contract";
import { Effect } from "effect";
import { sql } from "kysely";
import { afterAll, assert, beforeAll, expect, inject, test } from "vite-plus/test";

import { sweepUnusedBlobs } from "../src/blobs.ts";
import { Db, DB_SCHEMA, openDatabase } from "../src/db/database.ts";
import { requestProblemsFromIssues } from "../src/problem-details.ts";
import {
  problemResponse,
  blobRef,
  digestOf,
  type OneJob,
  protocolClient,
  startSystem,
  submitJob,
  uploadContent,
} from "./harness.ts";
import { reply, SCRIPTED_MODEL, SCRIPTED_MODELS } from "./scripted-model.ts";

// A job's Input files reach its Runner apart from the hub's answers, which name them only: the
// Runner the job is placed on downloads each a chunk at a time and puts it in the Workspace's
// `inputs/` folder before the agent starts.

const system = startSystem();

beforeAll(() => system.start());
afterAll(() => system.stop());

const SUBMISSION = {
  input: "Read the report.",
  outputContract: { schema: {} },
} satisfies OneJob;

/** An Input file at `path` holding `content`. */
function fileAt(filePath: string, content: string | Uint8Array) {
  return { path: filePath, content };
}

/** Text of more than two chunks, with characters of several bytes across the chunks' boundaries. */
const LARGE = "Grüße, 世界! ".repeat(150_000);

/** Runs the hub's hourly sweep now, on the test run's database. */
async function sweep() {
  await using db = openDatabase(inject("databaseUrl"));
  await Effect.runPromise(
    Effect.gen(function* () {
      return yield* Effect.provideService(sweepUnusedBlobs, Db, yield* Db.make(db));
    }),
  );
}

/** Ends every upload hold now, as seven days passing would. */
async function expireUploads() {
  await using db = openDatabase(inject("databaseUrl"));
  await sql`update ${sql.table(`${DB_SCHEMA}.organizationBlob`)} set "expiresAt" = now()`.execute(
    db,
  );
}

/** Which of `contents` the hub stores, by digest; no API shows blobs. */
async function storedOf(contents: readonly string[]) {
  const digests = contents.map(digestOf);
  await using db = openDatabase(inject("databaseUrl"));
  const { rows } = await sql<{ digest: string }>`
    select 'sha256:' || encode(sha256, 'hex') as digest from ${sql.table(`${DB_SCHEMA}.blob`)}
  `.execute(db);
  return contents.filter((_, index) => rows.some((row) => row.digest === digests[index]));
}

/** A Runner's side of the protocol on a socket the test opens itself. */
async function connectProtocolRunner() {
  const { key, socket } = await system.connectRunner();
  const runner = protocolClient(socket);
  return { runner, api: system.runnerClient({ "x-api-key": key }), close: () => socket.close() };
}

test("a sync names a job's Input files, and only the Runner the job is placed on reads them, a chunk at a time", async () => {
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
          chunkBytes: expect.any(Number),
        },
        {
          path: "empty.txt",
          digest: digestOf(""),
          originalSizeBytes: 0,
          chunkBytes: expect.any(Number),
        },
      ]),
    );
    const chunkBytes = listed?.find((file) => file.path === "report.txt")?.chunkBytes;
    assert(chunkBytes !== undefined);
    const count = Math.ceil(Buffer.byteLength(LARGE) / chunkBytes);
    const chunks: Buffer[] = [];
    for (let index = 0; index < count; index++) {
      const chunk = await placed.api.getInputFileChunk({ id, path: "report.txt", index });
      assert(chunk instanceof Blob, "a chunk arrives as a file");
      chunks.push(zstdDecompressSync(await chunk.arrayBuffer()));
    }
    expect(chunks.slice(0, -1).every((chunk) => chunk.length === chunkBytes)).toBe(true);
    expect(Buffer.concat(chunks).toString("utf8")).toBe(LARGE);
    await expect(
      placed.api.getInputFileChunk({ id, path: "report.txt", index: count }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      other.api.getInputFileChunk({ id, path: "report.txt", index: 0 }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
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
      const readsChunks = [0, Math.floor(jobs.length / 2), jobs.length - 1].includes(index);
      expect(listed.map((file) => file.path).toSorted()).toEqual(Object.keys(expected).toSorted());
      for (const [filePath, content] of Object.entries(expected)) {
        const file = listed.find((entry) => entry.path === filePath);
        assert(file);
        expect(file).toMatchObject({
          digest: digestOf(content),
          originalSizeBytes: Buffer.byteLength(content),
        });
        if (!readsChunks) continue;
        const chunks: Buffer[] = [];
        const count = Math.ceil(file.originalSizeBytes / file.chunkBytes);
        for (let chunkIndex = 0; chunkIndex < count; chunkIndex++) {
          const chunk = await placed.api.getInputFileChunk({
            id,
            path: filePath,
            index: chunkIndex,
          });
          assert(chunk instanceof Blob);
          chunks.push(zstdDecompressSync(await chunk.arrayBuffer()));
        }
        expect(Buffer.concat(chunks).toString("utf8")).toBe(content);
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
  // Bytes that are not UTF-8, in a file of more than two chunks.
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
  await sweep();
  expect(await storedOf([shared, own])).toEqual([]);
});

test("the sweep deletes uploads that were never published once they expire", async () => {
  await using db = openDatabase(inject("databaseUrl"));
  const upload = sql.table(`${DB_SCHEMA}.upload`);
  // As a request cut off after its first chunk leaves it.
  await sql`
    insert into ${upload} (id, sha256, "chunkBytes", "expiresAt")
    values (gen_random_uuid(), null, 1048576, now() - interval '1 second'),
      (gen_random_uuid(), null, 1048576, now() + interval '1 hour')
  `.execute(db);
  await sweep();
  const { rows } = await sql<{ count: number }>`
    select count(*)::int as count from ${upload} where sha256 is null
  `.execute(db);
  expect(rows).toEqual([{ count: 1 }]);
  await sql`delete from ${upload} where sha256 is null`.execute(db);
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
    await expect
      .poll(async () => (await client.jobs.get({ id })).status, { timeout: 15_000 })
      .toBe("failed");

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
  await using db = openDatabase(inject("databaseUrl"));
  await sql`
    update ${sql.table(`${DB_SCHEMA}.uploadChunk`)} set bytes = '\\x00'::bytea
    where "uploadId" = (
      select upload.id from ${sql.table(`${DB_SCHEMA}.upload`)} as upload
      join ${sql.table(`${DB_SCHEMA}.inputFile`)} as file on file.sha256 = upload.sha256
      where file."jobId" = ${id}
    )
  `.execute(db);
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

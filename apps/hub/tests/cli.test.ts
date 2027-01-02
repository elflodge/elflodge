import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodePath from "@effect/platform-node-shared/NodePath";
import { KEY_PERMISSIONS } from "contract";
import { Effect, Layer, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import * as z from "zod/mini";

import { startSystem } from "./harness.ts";
import { callTool, lastToolResult, reply } from "./scripted-model.ts";

// The `elflodge` command against a real hub and Runner, run as a caller runs it: in a
// process of its own, through the link pnpm makes to its bin. What it prints, the error it prints
// and how it exits.

const system = startSystem();

beforeAll(async () => {
  await system.start();
  await system.startRunner();
  process.env["ELFLODGE_URL"] = system.url().origin;
  process.env["ELFLODGE_API_KEY"] = await system.newJobsKey();
});
afterAll(() => system.stop());

const SUBMISSION = {
  agent: { outputContract: { schema: { type: "integer" } } },
  input: "Count to a million.",
};

const CLI = path.join(import.meta.dirname, "../node_modules/.bin/elflodge");
const NodeServices = NodeChildProcessSpawner.layer.pipe(
  Layer.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
);

/**
 * Runs `elflodge` with `argv` until it ends: the one line of JSON it printed, its stderr and its
 * exit code, read as the Runner's `runCommand` reads a command's. A command that cannot start fails.
 */
function elflodge(...argv: string[]) {
  return elflodgeIn(undefined, argv).pipe(
    Effect.map(({ lines, ...rest }) => ({ printed: lines[0], ...rest })),
    Effect.runPromise,
  );
}

/**
 * Runs `elflodge` with `argv` in the folder `cwd`, with `stdin` piped in if given: each line of JSON
 * it printed, and the rest.
 */
function elflodgeIn(cwd: string | undefined, argv: readonly string[], stdin?: string) {
  return Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(
      ChildProcess.make(CLI, argv, {
        cwd,
        ...(stdin === undefined ? {} : { stdin: Stream.encodeText(Stream.make(stdin)) }),
      }),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        Stream.mkString(Stream.decodeText(handle.stdout)),
        Stream.mkString(Stream.decodeText(handle.stderr)),
        handle.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    return {
      lines: stdout
        .split("\n")
        .filter((line) => line !== "")
        .map((line): unknown => JSON.parse(line)),
      stderr,
      exitCode,
    };
  }).pipe(Effect.scoped, Effect.provide(NodeServices));
}

test("jobs submit prints the IDs of the job it accepted from a file, and jobs wait prints the job once it has ended", async () => {
  system.model.setResponses([callTool("submit_output", { value: 1_000_000 })]);
  const dir = await mkdtemp(path.join(tmpdir(), "elflodge-cli-"));
  const file = path.join(dir, "job.json");
  await writeFile(file, JSON.stringify(SUBMISSION));
  const submitted = await elflodge("jobs", "submit", "--input", file);
  await rm(dir, { recursive: true });
  expect(submitted).toMatchObject({ exitCode: 0 });
  // The job's IDs alone, its custom ID made for this run.
  expect(submitted.printed).toEqual({ id: expect.any(String), customId: expect.any(String) });

  const { id } = z.parse(z.object({ id: z.string() }), submitted.printed);
  expect(await elflodge("jobs", "wait", "--id", id)).toMatchObject({
    printed: { id, status: "succeeded", output: 1_000_000 },
    exitCode: 0,
  });
});

test("jobs wait exits non-zero for a job that ended without succeeding", async () => {
  system.model.setResponses([reply("I cannot count that far.")]);
  const submitted = await elflodge("jobs", "submit", "--json", JSON.stringify(SUBMISSION));
  const { id } = z.parse(z.object({ id: z.string() }), submitted.printed);
  expect(await elflodge("jobs", "wait", "--id", id)).toMatchObject({
    printed: { id, status: "failed" },
    exitCode: 1,
  });
});

test("a call the hub refuses prints its Problem Details and exits non-zero", async () => {
  const { stderr, exitCode } = await elflodge("jobs", "get", "--id", crypto.randomUUID());
  expect(exitCode).toBe(1);
  expect(JSON.parse(stderr)).toMatchObject({ status: 404, title: "Not Found" });
});

// Each job lists the files in its `inputs/` folder, with their text, and submits the list.
const listInputs: FauxResponseFactory = ({ messages }) =>
  messages.some((message) => message.role === "toolResult")
    ? callTool("submit_output", { value: lastToolResult(messages).text })
    : callTool("bash", {
        command: `cd inputs && find . -type f | sort | while read -r f; do printf '%s=%s;' "$f" "$(cat "$f")"; done`,
      });

// `--wait` reads every 10 seconds, so the test waits for the jobs through the API instead: run
// again with the Batch's ID, as a caller runs it to wait, the command adds nothing and finds
// them ended at its first read. The CLI's own tests cover a wait that reads again.
test("batches submit --each uploads each file and folder as a job's Input files, and --wait --output-dir saves their outputs in order", async () => {
  system.model.setResponses([listInputs, listInputs, listInputs, listInputs]);
  const dir = await mkdtemp(path.join(tmpdir(), "elflodge-cli-"));
  await mkdir(path.join(dir, "claim/photos"), { recursive: true });
  await writeFile(path.join(dir, "notes.txt"), "one");
  await writeFile(path.join(dir, "claim/form.txt"), "form");
  await writeFile(path.join(dir, "claim/photos/front.txt"), "front");
  await writeFile(path.join(dir, "claim/.hidden"), "hidden");
  await writeFile(path.join(dir, "schema.json"), JSON.stringify({ type: "string" }));
  const id = crypto.randomUUID();
  const submit = [
    "batches",
    "submit",
    "--each",
    "./notes.txt",
    "claim/",
    "--output-schema",
    "schema.json",
    "--id",
    id,
  ];

  const submitted = await Effect.runPromise(elflodgeIn(dir, submit));
  expect(submitted.exitCode).toBe(0);
  const client = await system.clientWithNewJobsKey();
  await expect
    .poll(
      async () => {
        const { queued, running, paused } = (await client.batches.get({ id })).jobCounts;
        return queued + running + paused;
      },
      { timeout: 15_000 },
    )
    .toBe(0);
  const { lines, exitCode } = await Effect.runPromise(
    elflodgeIn(dir, [...submit, "--wait", "--output-dir", "outputs"]),
  );
  const saved = (await readFile(path.join(dir, "outputs/output.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line): unknown => JSON.parse(line));
  await rm(dir, { recursive: true });

  expect(exitCode).toBe(0);
  expect(lines).toMatchObject([{ jobCounts: { succeeded: 2 } }]);
  expect(saved).toEqual([
    {
      id: expect.any(String),
      customId: "notes.txt",
      status: "succeeded",
      output: expect.stringMatching(/^\.\/notes\.txt=one;\s*$/),
    },
    {
      id: expect.any(String),
      customId: "claim",
      status: "succeeded",
      output: expect.stringMatching(/^\.\/form\.txt=form;\.\/photos\/front\.txt=front;\s*$/),
    },
  ]);
}, 30_000);

// A Runner gives jobs Secrets only on Linux.
test.runIf(process.platform === "linux")(
  "secrets set stores the value piped in, which a Batch submitted with --secrets may use",
  async () => {
    const { key } = await system.createApiKey({
      permissions: { job: [...KEY_PERMISSIONS.job], secret: [...KEY_PERMISSIONS.secret] },
    });
    vi.stubEnv("ELFLODGE_API_KEY", key);
    const dir = await mkdtemp(path.join(tmpdir(), "elflodge-cli-"));
    const run = (argv: string[], stdin?: string) => Effect.runPromise(elflodgeIn(dir, argv, stdin));
    const set = ["secrets", "set", "--name", "API_TOKEN", "--hosts", "api.example.com"];
    const stored = { name: "API_TOKEN", hosts: ["api.example.com"], header: "authorization" };
    expect(await run(set, "the-real-value\n")).toMatchObject({ lines: [stored], exitCode: 0 });
    expect(await run(["secrets", "list"])).toMatchObject({ lines: [[stored]] });

    await writeFile(path.join(dir, "schema.json"), JSON.stringify({ type: "string" }));
    await writeFile(path.join(dir, "jobs.jsonl"), '{"customId":"one","input":"Sign in."}\n');
    system.model.setResponses([
      callTool("bash", { command: "echo $API_TOKEN" }),
      (context) => callTool("submit_output", { value: lastToolResult(context.messages).text }),
    ]);
    const options = ["--output-schema", "schema.json", "--secrets", "API_TOKEN"];
    const waited = ["--wait", "--output-dir", "out"];
    expect(await run(["batches", "submit", "jobs.jsonl", ...options, ...waited])).toMatchObject({
      exitCode: 0,
    });
    expect(await readFile(path.join(dir, "out/output.jsonl"), "utf8")).toContain("elf_secret_");
    vi.unstubAllEnvs();
  },
  30_000,
);

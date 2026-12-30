import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink } from "node:fs/promises";
import type { RequestListener } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { expect, onTestFinished, test } from "vite-plus/test";

import { runCli } from "./run-cli.ts";

const REPORT = "Revenue grew 4%.";

/** A hub with one succeeded job, whose one artifact, `reports/q3.md`, downloads as `served`. */
function hubServing(served: string): RequestListener {
  return (request, response) => {
    if (request.url?.includes("/artifacts/")) {
      response.writeHead(200, { "content-type": "application/octet-stream" }).end(served);
      return;
    }
    response.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        id: "0197a3c4-0000-7000-8000-000000000001",
        batchId: "q3",
        customId: "q3",
        createdAt: new Date().toISOString(),
        startedAt: null,
        endedAt: null,
        status: "succeeded",
        usage: { totalTokens: 0, cost: { totalUsd: 0 } },
        lastReportedAt: null,
        output: "Done.",
        artifacts: [
          {
            path: "reports/q3.md",
            digest: `sha256:${createHash("sha256").update(REPORT).digest("hex")}`,
            sizeBytes: REPORT.length,
          },
        ],
      }),
    );
  };
}

test("jobs download --input-files saves the files a job was given, whatever its status", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "jobs-download-"));
  onTestFinished(() => rm(cwd, { recursive: true }));
  const files = [
    {
      path: "claims/q3.md",
      digest: `sha256:${createHash("sha256").update(REPORT).digest("hex")}`,
      sizeBytes: REPORT.length,
    },
  ];
  const given = await runCli(
    ["jobs", "download", "--id", "0197a3c4-0000-7000-8000-000000000001", "--input-files"],
    {
      cwd,
      hub: (request, response) => {
        if (request.url?.endsWith("/inputs/claims/q3.md")) {
          response.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end(REPORT);
        } else if (request.url?.endsWith("/inputs")) {
          response
            .writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify({ input: null, files }));
        } else response.writeHead(404).end();
      },
    },
  );
  expect(given).toMatchObject({ exitCode: 0 });
  expect(JSON.parse(given.stdout)).toEqual(files);
  expect(await readFile(path.join(cwd, "claims/q3.md"), "utf8")).toBe(REPORT);
});

test("jobs download saves a job's files at their paths, and never overwrites a file, writes outside the folder or keeps a damaged one", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "jobs-download-"));
  onTestFinished(() => rm(cwd, { recursive: true }));
  const download = (served: string, dir: string) =>
    runCli(
      ["jobs", "download", "--id", "0197a3c4-0000-7000-8000-000000000001", "--output-dir", dir],
      { hub: hubServing(served), cwd },
    );

  expect(await download(REPORT, "q3")).toMatchObject({ exitCode: 0 });
  expect(await readFile(path.join(cwd, "q3/reports/q3.md"), "utf8")).toBe(REPORT);

  expect(await download(REPORT, "q3")).toMatchObject({
    exitCode: 1,
    stderr: expect.stringContaining("already exists"),
  });
  expect(await readFile(path.join(cwd, "q3/reports/q3.md"), "utf8")).toBe(REPORT);

  await mkdir(path.join(cwd, "elsewhere"));
  await mkdir(path.join(cwd, "linked"));
  await symlink("../elsewhere", path.join(cwd, "linked/reports"));
  expect(await download(REPORT, "linked")).toMatchObject({ exitCode: 1 });
  expect(await readdir(path.join(cwd, "elsewhere"))).toEqual([]);

  expect(await download("Revenue grew", "damaged")).toMatchObject({ exitCode: 1 });
  expect(await readdir(path.join(cwd, "damaged/reports"))).toEqual([]);
});

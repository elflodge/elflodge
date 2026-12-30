import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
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

test("jobs download saves a job's files at their paths, and neither overwrites a file nor keeps a damaged one", async () => {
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

  expect(await download("Revenue grew", "damaged")).toMatchObject({ exitCode: 1 });
  expect(await readdir(path.join(cwd, "damaged/reports"))).toEqual([]);
});

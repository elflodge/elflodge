import type { Browser } from "playwright";
import { expect as expectBrowser } from "playwright/test";
import { afterAll, beforeAll, expect, onTestFinished, test } from "vite-plus/test";

import { launchDashboardBrowser, newMember, signInAt } from "../dashboard-browser.ts";
import { startSystem, submitJob, untilStatus } from "../harness.ts";
import { callTool, untilAborted } from "../scripted-model.ts";

// What the hub and a Runner take from the job page: a member's Pause stops the job on its Runner,
// and a Resume carries it on there to its Output. And what the page takes from the hub: a file the
// job was given, which the browser loads from the hub itself.

/** A PDF from a stranger: one page, all of it a link to another site. */
const PDF = Buffer.from(`%PDF-1.7
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R
  /Resources << /Font << /F1 5 0 R >> >> /Annots [6 0 R] >> endobj
4 0 obj << /Length 45 >> stream
BT /F1 24 Tf 60 760 Td (Seventeen invoices) Tj ET
endstream endobj
5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj
6 0 obj << /Type /Annot /Subtype /Link /Rect [0 0 595 842]
  /A << /S /URI /URI (https://elsewhere.example/) >> >> endobj
trailer << /Root 1 0 R >>
`);

const system = startSystem();
let browser: Browser;

beforeAll(async () => {
  await system.start();
  browser = await launchDashboardBrowser(system);
});
afterAll(async () => {
  await browser?.close();
  await system.stop();
});

test("a member pauses a listed job, finds it paused in its Batch, and resumes it to its Output, beside a file it was given", async () => {
  const client = await system.clientWithNewJobsKey();
  await system.startRunner();
  onTestFinished(() => system.stopRunner());
  system.model.setResponses([untilAborted]);
  const job = await submitJob(client, {
    customId: "april-invoices",
    input: "Count the invoices.",
    outputContract: { schema: { type: "integer" } },
    files: [{ path: "scans/april.pdf", content: PDF }],
  });
  await untilStatus(client, job.id, "running");

  const page = await browser.newPage();
  onTestFinished(() => page.close());
  // Installed first, so the test can move the page's clock to its next poll.
  await page.clock.install();
  await signInAt(system, page, "jobs", await newMember(system, "Job reader"));
  await page.getByRole("link", { name: "april-invoices" }).click();
  const pause = page.getByRole("button", { name: "Pause", exact: true });
  await pause.click();
  // The Runner stops the model call in progress and reports the job paused.
  await untilStatus(client, job.id, "paused");
  await page.getByRole("link", { name: "its jobs" }).click();
  await expectBrowser(page).toHaveURL(new RegExp(`batchId=${job.batchId}`));
  const row = page.getByRole("row").filter({ hasText: "april-invoices" });
  await expectBrowser(row).toContainText("Paused");

  // Resumed, the job's next model call gives its Output.
  system.model.setResponses([callTool("submit_output", { value: 17 })]);
  await row.getByRole("link", { name: "april-invoices" }).click();
  await page.getByRole("button", { name: "Resume", exact: true }).click();
  await untilStatus(client, job.id, "succeeded");
  // The page follows the job's Events every five seconds.
  await page.clock.fastForward(5_000);
  await expectBrowser(page.getByLabel("Output", { exact: true }).locator("code")).toHaveText("17");
  // With an Output to check, the page shows the file, and nothing in it leads the member away.
  const file = page.getByRole("region", { name: "Input file scans/april.pdf" });
  await expectBrowser(file).toContainText("Seventeen invoices");
  const address = page.url();
  await file.locator(".linkAnnotation").click();
  await expectBrowser(file).toContainText("Seventeen invoices");
  expect(page.url()).toBe(address);
}, 45_000);

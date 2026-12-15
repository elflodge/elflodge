import { expect, vi } from "vite-plus/test";
import { userEvent, type BrowserPage, type Locator } from "vite-plus/test/browser/context";

import type { Hub } from "../hub.ts";
import { NOW, NO_JOBS_LISTED, aListedJob, aRunner } from "../records.ts";
import { check, focus, historyIndex, mountAgain, test, texts } from "./dashboard.tsx";

// The jobs list, which the dashboard opens on: what an empty hub says to do, the filters and pages
// it reads, held in the address, and the hub strip's counts that lead to it.

/** The jobs the list shows, a row each. */
function rows(page: BrowserPage) {
  return page
    .getByRole("table", { name: "Jobs" })
    .getByRole("row")
    .filter({ has: page.getByRole("cell") });
}

test("a job with a blank Custom ID is linked by its job ID", async ({ hub, open }) => {
  const job = aListedJob("   ");
  hub.jobs.list.answers({ jobs: [job], hasMore: false });
  const page = await open("jobs");
  await expect
    .element(rows(page).getByRole("link", { name: job.id, exact: true }))
    .toHaveAttribute("href", `/dashboard/jobs/${job.id}`);
});

test("the dashboard opens on the jobs list, which on an empty hub says to add a Runner, and once one is connected, to submit a job", async ({
  hub,
  open,
}) => {
  hub.jobs.list.answers(NO_JOBS_LISTED);
  const roster = hub.runners.list.hold();
  const page = await open("");
  await expect.poll(() => location.href).toBe(`${location.origin}/dashboard/jobs`);
  await expect.element(page.getByRole("heading", { name: "Jobs", level: 1 })).toBeVisible();
  await expect.element(page.getByRole("heading", { name: "No jobs yet" })).toBeVisible();
  const nextStep = page.getByText("Choose Submit a job to run your first job.");
  await expect.element(nextStep).toHaveLength(0);
  await expect.element(page.getByRole("link", { name: "Add Runner" })).toHaveLength(0);
  roster.release();
  await expect
    .element(page.getByRole("link", { name: "Add Runner" }))
    .toHaveAttribute("href", "/dashboard/runners");

  const batches = page
    .getByRole("navigation", { name: "Destinations" })
    .getByRole("link", { name: "Batches" });
  // Focus and the pointer on a link start no read of its page.
  await focus(batches);
  await batches.hover();
  await vi.advanceTimersByTimeAsync(100);
  expect(hub.batches.list.calls).toHaveLength(0);

  // A Runner connects. The hub strip reads the Runners every five seconds, and the advice follows.
  hub.runners.list.answers([aRunner("host-1")]);
  await vi.advanceTimersByTimeAsync(5_000);
  await expect
    .element(
      page
        .getByRole("region", { name: "The hub now" })
        .getByRole("link", { name: "Runners 1 of 1 connected" }),
    )
    .toBeVisible();
  await expect.element(nextStep).toBeVisible();
  await expect
    .element(page.getByRole("link", { name: "Submit a job" }))
    .toHaveAttribute("href", "/dashboard/jobs/new");
  // By part of its name, so a control that offers it under a longer name is absent too.
  await expect
    .element(page.getByRole("link", { name: "Add Runner", exact: false }))
    .toHaveLength(0);
});

test("filters held in the address go with the list's read and survive the app mounting again there, and Apply reads the list again in place", async ({
  hub,
  open,
}) => {
  const [a, b, c] = ["a", "b", "c"].map((customId) => aListedJob(customId, { batchId: "march" }));
  if (!a || !b || !c) throw new Error("Three jobs were made");
  const cancelled = { ...b, status: "cancelled" as const, endedAt: NOW };
  hub.jobs.list.answers({ jobs: [a, cancelled, c], hasMore: false });
  const page = await open("jobs");
  await expect.element(rows(page)).toHaveLength(3);
  const filters = page.getByRole("button", { name: "Filters" });
  const sheet = page.getByRole("dialog", { name: "Filter the jobs" });
  const applied = page.getByRole("list", { name: "Applied filters" }).getByRole("listitem");
  await expect.element(applied).toHaveLength(0);
  await filters.click();
  await check(sheet.getByRole("checkbox", { name: "Cancelled" }));
  await check(sheet.getByRole("checkbox", { name: "Failed" }));
  await sheet.getByLabelText("Batch").fill("march");
  // Which jobs match is the hub's to say.
  hub.jobs.list.answers({ jobs: [cancelled], hasMore: false });
  const first = hub.jobs.list.hold();
  await sheet.getByRole("button", { name: "Apply" }).click();
  // The sheet closes and the page says what applies before the hub answers.
  await first.arrived;
  await expect.element(sheet).toHaveLength(0);
  await expect.element(filters).toHaveFocus();
  await expect.poll(() => texts(applied)).toEqual(["Status: Failed, Cancelled", "Batch: march"]);
  first.release();
  await expect.element(rows(page)).toHaveLength(1);
  await expectFocusPastRunnersRead(hub, page, filters, "host-2");

  /** The list, its read, the page's words and the closed sheet's fields show the filters. */
  async function expectFiltered() {
    await expect.element(rows(page)).toHaveLength(1);
    expect(hub.jobs.list.calls.at(-1)).toEqual({
      status: ["failed", "cancelled"],
      batchId: "march",
      limit: 50,
    });
    await expect.poll(() => texts(applied)).toEqual(["Status: Failed, Cancelled", "Batch: march"]);
    await expect.element(sheet).toHaveLength(0);
    await filters.click();
    await expect.element(sheet.getByRole("checkbox", { name: "Cancelled" })).toBeChecked();
    await expect.element(sheet.getByLabelText("Batch")).toHaveValue("march");
  }
  await expectFiltered();
  // What a reload keeps is the address: the app mounted again there, with nothing it read before.
  mountAgain();
  await expectFiltered();

  // Apply again reads the list in place: it adds no entry to the history.
  const entry = historyIndex();
  const read = hub.jobs.list.hold();
  await focus(sheet.getByRole("button", { name: "Apply" }));
  await userEvent.keyboard("{Enter}");
  expect(await read.arrived).toEqual({
    status: ["failed", "cancelled"],
    batchId: "march",
    limit: 50,
  });
  await expect.element(sheet).toHaveLength(0);
  await expect.element(filters).toHaveFocus();
  read.release();
  await expectFocusPastRunnersRead(hub, page, filters, "host-3");
  expect(historyIndex()).toBe(entry);
});

test("closing Filters keeps edits not yet applied, Apply refuses a Batch ID the hub could not have, and Back restores the filters before", async ({
  hub,
  open,
}) => {
  hub.jobs.list.answers({ jobs: [aListedJob("a")], hasMore: false });
  const page = await open("jobs?batchId=march");
  const filters = page.getByRole("button", { name: "Filters" });
  const sheet = page.getByRole("dialog", { name: "Filter the jobs" });
  const batch = sheet.getByLabelText("Batch");
  const applied = page.getByRole("list", { name: "Applied filters" }).getByRole("listitem");
  await filters.click();
  await batch.fill("not an ID");
  await userEvent.keyboard("{Escape}");
  await expect.element(sheet).toHaveLength(0);
  await expect.element(filters).toHaveFocus();
  await expect.poll(() => texts(applied)).toEqual(["Batch: march"]);

  await filters.click();
  await expect.element(batch).toHaveValue("not an ID");
  await sheet.getByRole("button", { name: "Apply" }).click();
  await expect.element(batch).toHaveFocus();
  expect(location.search).toBe("?batchId=march");

  await batch.fill("april");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => texts(applied)).toEqual(["Batch: april"]);
  history.back();
  await expect.poll(() => texts(applied)).toEqual(["Batch: march"]);
  await filters.click();
  await expect.element(batch).toHaveValue("march");
});

/**
 * Focus stays on the element Apply left it on once the form offers `runner`, a Runner that connected
 * since, and that no earlier read of the Runners listed, which the hub strip reads every five
 * seconds.
 */
async function expectFocusPastRunnersRead(
  hub: Hub,
  page: BrowserPage,
  focused: Locator,
  runner: string,
) {
  const element = focused.element();
  hub.runners.list.answers([aRunner(runner)]);
  await vi.advanceTimersByTimeAsync(5_000);
  await expect
    .element(page.getByCSS('select[name="runnerId"] option').filter({ hasText: runner }))
    .toBeInTheDocument();
  expect(document.activeElement).toBe(element);
}

test("a link reads the exact Batch a page at a time", async ({ hub, open }) => {
  // As the hub lists them, newest first.
  const jobs = Array.from({ length: 51 }, (_, index) =>
    aListedJob(`page-${50 - index}`, { batchId: "2026" }),
  );
  hub.jobs.list.answers(({ after, limit }) => {
    const start = after === undefined ? 0 : jobs.findIndex((job) => job.id === after) + 1;
    return { jobs: jobs.slice(start, start + limit), hasMore: start + limit < jobs.length };
  });
  const page = await open("jobs?batchId=2026");
  /** The custom IDs of the jobs the list shows. */
  const names = rows(page)
    .getByRole("cell", { name: /^page-\d+/ })
    .getByText(/^page-\d+$/);
  const customIds = jobs.map((job) => job.customId);

  await expect.poll(() => texts(names)).toEqual(customIds.slice(0, 50));
  expect(hub.jobs.list.calls.at(-1)).toEqual({ status: [], batchId: "2026", limit: 50 });
  await page.getByRole("link", { name: "Older jobs" }).click();
  await expect.poll(() => texts(names)).toEqual(customIds.slice(50));
  expect(hub.jobs.list.calls.at(-1)).toEqual({
    status: [],
    batchId: "2026",
    after: jobs[49]?.id,
    limit: 50,
  });
  await expect
    .element(page.getByRole("link", { name: "Older jobs", exact: false }))
    .toHaveLength(0);
  await page.getByRole("link", { name: "Newest jobs" }).click();
  await expect.poll(() => texts(names)).toEqual(customIds.slice(0, 50));
});

test("a count in the strip opens the list of the jobs it counts", async ({ hub, open }) => {
  const queued = aListedJob("strip-queued");
  const cancelled = aListedJob("strip-cancelled", { status: "cancelled", endedAt: NOW });
  hub.jobs.counts.answers({
    jobCounts: { queued: 1, running: 0, paused: 0 },
    statusUnknownJobCounts: { queued: 0, running: 0 },
  });
  hub.jobs.list.answers({ jobs: [queued, cancelled], hasMore: false });
  const page = await open("jobs");
  await expect.element(rows(page).getByText("strip-cancelled")).toBeVisible();

  hub.jobs.list.answers({ jobs: [queued], hasMore: false });
  const link = page
    .getByRole("region", { name: "The hub now" })
    .getByRole("link", { name: "1 queued" });
  await link.click();
  await expect.element(link).toHaveAttribute("aria-current", "page");
  await expect.poll(() => location.search).toMatch(/status=/);
  await expect
    .element(page.getByRole("list", { name: "Applied filters" }))
    .toHaveTextContent("Status: Queued");
  await expect.poll(() => hub.jobs.list.calls.at(-1)).toEqual({ status: ["queued"], limit: 50 });
});

test("clearing an empty result moves focus to Filters", async ({ hub, open }) => {
  hub.jobs.list.answers(NO_JOBS_LISTED);
  const page = await open("jobs?batchId=march");
  await page.getByRole("link", { name: "Clear the filters" }).click();
  await expect.poll(() => location.search).toBe("");
  await expect.element(page.getByRole("heading", { name: "No jobs yet" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Filters" })).toHaveFocus();
  await expect.element(page.getByRole("list", { name: "Applied filters" })).toHaveLength(0);
});

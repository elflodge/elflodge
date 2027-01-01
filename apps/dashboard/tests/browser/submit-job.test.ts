import { expect, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser/context";

import type { Hub } from "../hub.ts";
import { aBatch, aJob, JOB_LIMITS, jobsCounted, MODELS, NO_JOBS_LISTED } from "../records.ts";
import {
  historyIndex,
  descriptionOnFocus,
  liveRegions,
  type Open,
  readAgain,
  test,
} from "./dashboard.tsx";

// Submit a job: the hub's refusals at their fields, and leaving a draft. What the hub does with the
// job is in tests/journeys.

test("a member can correct the limits the hub refused without retyping the job", async ({
  hub,
  open,
}) => {
  hub.jobs.limits.answers(JOB_LIMITS);
  const maxima = [
    { message: "Must be at most 5, the hub's maximum", path: ["agent", "modelBudgetUsd"] },
    { message: "Must be at most 86400, the hub's maximum", path: ["agent", "runTimeoutSeconds"] },
  ];
  hub.batches.create.refusesInput(maxima);
  const page = await open("jobs/new");
  const values = [
    ["Instructions", "Read each invoice."],
    ["Input", "Invoice 17"],
    ["Output schema", '{"type":"integer"}'],
    ["Custom ID", "invoice-17"],
    ["Model budget", "6"],
    ["Run timeout", "90000"],
  ] as const;
  for (const [label, value] of values)
    await page.getByLabelText(label, { exact: label === "Input" }).fill(value);
  const budget = page.getByLabelText(/^Model budget/);
  const timeout = page.getByLabelText(/^Run timeout/);
  const words = descriptionOnFocus(budget);
  await page.getByRole("button", { name: "Submit job" }).click();
  await expect.element(budget).toHaveFocus();
  expect(words).toEqual([
    expect.stringContaining("At most"),
    expect.stringContaining("Must be at most 5, the hub's maximum"),
  ]);
  await expect.element(budget).toHaveAccessibleDescription(/Must be at most 5, the hub's maximum/);
  await expect
    .element(timeout)
    .toHaveAccessibleDescription(/Must be at most 86400, the hub's maximum/);
  // Long enough for a queued polite announcement to reach its region: focus already describes the
  // refusal (ADR 0053).
  await vi.advanceTimersByTimeAsync(500);
  await expect.element(liveRegions().filter({ hasText: "the hub's maximum" })).toHaveLength(0);
  for (const [label, value] of values)
    await expect
      .element(page.getByLabelText(label, { exact: label === "Input" }))
      .toHaveDisplayValue(value);

  // An edit ends the refusal at its own field only.
  await budget.fill(".5");
  await expect.element(budget).not.toHaveAttribute("aria-invalid", "true");
  await expect.element(timeout).toHaveAttribute("aria-invalid", "true");
  await timeout.fill("60");
  const job = aJob("invoice-17", { batchId: "invoice-17" });
  hub.batches.create.answers({
    ...aBatch("invoice-17", { jobCounts: jobsCounted({ queued: 1 }) }),
    jobs: [{ created: true, job: { id: job.id, customId: "invoice-17" } }],
  });
  hub.jobs.get.answers(job);
  hub.jobs.events.answers({ events: [], hasMore: false, status: job.status, job });
  await page.getByRole("button", { name: "Submit job" }).click();
  await expect.element(page.getByRole("heading", { level: 1 })).toMatchTextContent("invoice-17");
  expect(hub.batches.create.calls.at(-1)).toMatchObject({
    id: "invoice-17",
    agent: {
      instructions: "Read each invoice.",
      outputContract: { schema: { type: "integer" } },
      modelBudgetUsd: 0.5,
      runTimeoutSeconds: 60,
    },
    jobs: [{ customId: "invoice-17", input: "Invoice 17" }],
  });
});

/** Arranges the hub to take a job, and returns what the page sent for its agent once it shows. */
async function agentSent(hub: Hub, page: Awaited<ReturnType<Open>>) {
  const job = aJob("invoice-17", { batchId: "invoice-17" });
  hub.batches.create.answers({
    ...aBatch("invoice-17", { jobCounts: jobsCounted({ queued: 1 }) }),
    jobs: [{ created: true, job: { id: job.id, customId: "invoice-17" } }],
  });
  hub.jobs.get.answers(job);
  hub.jobs.events.answers({ events: [], hasMore: false, status: job.status, job });
  await page.getByRole("button", { name: "Submit job" }).click();
  await expect.element(page.getByRole("heading", { level: 1 })).toMatchTextContent("invoice-17");
  return hub.batches.create.calls.at(-1)?.agent;
}

test("a job submitted without choosing a model names none, leaving it to the Organization's default", async ({
  hub,
  open,
}) => {
  hub.jobs.limits.answers(JOB_LIMITS);
  const page = await open("jobs/new");
  await page.getByLabelText("Input", { exact: true }).fill("Invoice 17");
  await expect
    .element(page.getByRole("combobox", { name: "Model" }))
    .toMatchTextContent(/^Default\s*openrouter\/free openrouter\s*$/);
  await expect
    .element(page.getByRole("combobox", { name: "Thinking" }))
    .toMatchTextContent("Default (medium)");
  const agent = await agentSent(hub, page);
  expect(agent).not.toHaveProperty("model");
  expect(agent).not.toHaveProperty("thinkingLevel");
});

test("a member picks the model and the thinking level a job runs on", async ({ hub, open }) => {
  hub.jobs.limits.answers(JOB_LIMITS);
  const page = await open("jobs/new");
  await page.getByLabelText("Input", { exact: true }).fill("Invoice 17");
  const model = page.getByRole("combobox", { name: "Model" });
  const thinking = page.getByRole("combobox", { name: "Thinking" });
  await thinking.click();
  await page.getByRole("option", { name: "low", exact: true }).click();
  await expect.element(thinking).toMatchTextContent("low");
  await model.click();
  // By its provider's name, which two providers' models of one ID are told apart by.
  await page.getByRole("combobox", { name: "Search" }).fill("codex");
  const found = page.getByRole("listbox").getByRole("option");
  await expect.element(found).toHaveLength(1);
  await found.click();
  await expect.element(model).toMatchTextContent(/^gpt-6-sol openai-codex\s*Web search$/);
  // The model lacks the level picked before it, so the choice is the model's own again.
  await expect.element(thinking).toMatchTextContent("Default (high)");
  await thinking.click();
  await expect.element(page.getByRole("listbox").getByRole("option")).toHaveLength(3);
  await page.getByRole("option", { name: "max", exact: true }).click();
  expect(await agentSent(hub, page)).toMatchObject({
    model: { provider: "openai-codex", modelId: "gpt-6-sol" },
    thinkingLevel: "max",
  });
});

test("a model the hub refuses is said at the Model field, and choosing another ends it", async ({
  hub,
  open,
}) => {
  hub.jobs.limits.answers(JOB_LIMITS);
  const refusal =
    'No registered Runner offers the model "openrouter/free" of the provider "openrouter". It is the Organization\'s default model';
  hub.batches.create.refusesInput([{ message: refusal, path: ["agent", "model"] }]);
  const page = await open("jobs/new");
  await page.getByLabelText("Input", { exact: true }).fill("Invoice 17");
  await page.getByRole("button", { name: "Submit job" }).click();
  const model = page.getByRole("combobox", { name: "Model" });
  await expect.element(model).toHaveFocus();
  await expect.element(model).toHaveAccessibleDescription(refusal);
  await model.click();
  await page.getByRole("option", { name: /gpt-6-sol/ }).click();
  await expect.element(model).not.toHaveAccessibleDescription();
});

test("a member leaving typed input, by a link or by Back, can stay with the draft or discard it", async ({
  hub,
  open,
}) => {
  hub.jobs.list.answers(NO_JOBS_LISTED);
  hub.jobs.limits.answers(JOB_LIMITS);
  // From the Jobs list, so Back has somewhere to go.
  const page = await open("jobs");
  await page.getByRole("link", { name: "Submit a job" }).click();
  const input = page.getByLabelText("Input");
  const jobs = page
    .getByRole("navigation", { name: "Where this is" })
    .getByRole("link", { name: "Jobs" });
  const dialog = page.getByRole("alertdialog", { name: "Leave without submitting?" });
  const stay = dialog.getByRole("button", { name: "Stay" });
  await input.fill("Still writing.");
  await jobs.click();
  await expect.element(stay).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).toHaveLength(0);
  await expect.element(input).toHaveValue("Still writing.");
  await jobs.click();
  await stay.click();
  await expect.element(dialog).toHaveLength(0);
  await expect.element(jobs).toHaveFocus();
  history.back();
  await stay.click();
  await expect.element(dialog).toHaveLength(0);
  await expect.poll(() => location.href).toMatch(/\/jobs\/new$/);
  await expect.element(input).toHaveValue("Still writing.");
  const entry = historyIndex();
  await jobs.click();
  await dialog.getByRole("button", { name: "Leave the page" }).click();
  await expect.element(page.getByRole("heading", { name: "Jobs" })).toBeVisible();
  await expect.element(dialog).toHaveLength(0);
  expect(historyIndex()).toBe(entry + 1);
  await expect.element(page.getByCSS("[inert]")).toHaveLength(0);
  await expect.element(page.getByCSS('[data-slot="alert-dialog-content"]')).toHaveLength(0);
});

test("a job refused on its model is sent again on that model, though the Runners offer none by then", async ({
  hub,
  open,
}) => {
  hub.jobs.limits.answers(JOB_LIMITS);
  const page = await open("jobs/new");
  await page.getByLabelText("Input", { exact: true }).fill("Invoice 17");
  const model = page.getByRole("combobox", { name: "Model" });
  await model.click();
  await page.getByRole("option", { name: /gpt-6-sol/ }).click();
  hub.batches.create.refusesInput([
    {
      message: 'No registered Runner offers the model "gpt-6-sol" of the provider "openai-codex"',
      path: ["agent", "model"],
    },
  ]);
  await page.getByRole("button", { name: "Submit job" }).click();
  await expect.element(model).toHaveFocus();

  // Its Runner is removed, the last one.
  hub.models.list.answers({ ...MODELS, models: [] });
  readAgain();
  await expect.element(model).toMatchTextContent(/^gpt-6-sol openai-codex\s*No Runner offers it$/);
  expect(await agentSent(hub, page)).toMatchObject({
    model: { provider: "openai-codex", modelId: "gpt-6-sol" },
  });
});

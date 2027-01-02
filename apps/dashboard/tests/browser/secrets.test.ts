import { expect } from "vite-plus/test";

import { JOB_LIMITS, aSecret } from "../records.ts";
import { test } from "./dashboard.tsx";

// The Secrets page, and choosing Secrets for a job.

test("an owner adds, replaces and deletes a Secret, whose value the page does not keep", async ({
  hub,
  open,
}) => {
  const page = await open("secrets");
  await page.getByRole("button", { name: "Add a Secret" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox", { name: "Name" }).fill("GITHUB_TOKEN");
  await dialog.getByLabelText("Value").fill("the-real-value");
  await dialog.getByRole("textbox", { name: "Hosts" }).fill("github.com\napi.github.com\n");
  hub.secrets.set.answers(aSecret());
  const adding = hub.secrets.set.hold();
  await dialog.getByRole("button", { name: "Save the Secret" }).click();
  expect(await adding.arrived).toEqual({
    name: "GITHUB_TOKEN",
    value: "the-real-value",
    hosts: ["github.com", "api.github.com"],
    header: "authorization",
  });
  hub.secrets.list.answers([aSecret()]);
  adding.release();
  await expect.element(page.getByRole("status").filter({ hasText: "is saved" })).toHaveFocus();
  const listed = page.getByRole("list", { name: "Secrets" });
  await expect.element(listed).toMatchTextContent("github.com, api.github.com");

  // Adding never replaces, which would reach jobs that use the Secret.
  await page.getByRole("button", { name: "Add a Secret" }).click();
  const name = dialog.getByRole("textbox", { name: "Name" });
  await name.fill("GITHUB_TOKEN");
  await expect.element(name).toBeInvalid();
  await dialog.getByRole("button", { name: "Cancel" }).click();

  // Replacing starts from what is stored, except the value, which the hub never gives back.
  await page.getByRole("button", { name: "Replace GITHUB_TOKEN" }).click();
  await expect
    .element(dialog.getByRole("textbox", { name: "Hosts" }))
    .toHaveValue("github.com\napi.github.com");
  await expect.element(dialog.getByLabelText("Value")).toHaveValue("");
  await dialog.getByRole("button", { name: "Cancel" }).click();

  await page.getByRole("button", { name: "Delete GITHUB_TOKEN" }).click();
  hub.secrets.delete.answers(undefined);
  hub.secrets.list.answers([]);
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete GITHUB_TOKEN" }).click();
  await expect.element(page.getByRole("status").filter({ hasText: "is deleted" })).toHaveFocus();
  await expect.element(page.getByRole("heading", { name: "No Secrets yet" })).toBeVisible();
});

test("a job names the Secrets chosen for it, and one the hub lacks is refused beside them", async ({
  hub,
  open,
}) => {
  hub.secrets.list.answers([aSecret(), aSecret({ name: "NPM_TOKEN" })]);
  hub.jobs.limits.answers(JOB_LIMITS);
  const page = await open("jobs/new");
  await page.getByLabelText("Input", { exact: true }).fill("Publish it.");
  await page.getByRole("checkbox", { name: "GITHUB_TOKEN" }).click();
  await page.getByRole("checkbox", { name: "NPM_TOKEN" }).click();
  // Each has a variable of its own name until the member gives it another, which no other may have.
  const variable = page.getByRole("textbox", { name: "Variable of NPM_TOKEN" });
  await expect.element(variable).toHaveValue("NPM_TOKEN");
  await variable.fill("GITHUB_TOKEN");
  await expect.element(variable).toBeInvalid();
  await page.getByRole("checkbox", { name: "GITHUB_TOKEN" }).click();
  await expect.element(variable).toBeValid();
  hub.batches.create.refusesInput([
    { message: "There is no such Secret", path: ["agent", "secrets", "GITHUB_TOKEN"] },
  ]);
  const sent = hub.batches.create.hold();
  await page.getByRole("button", { name: "Submit job" }).click();
  expect(await sent.arrived).toMatchObject({ agent: { secrets: { GITHUB_TOKEN: "NPM_TOKEN" } } });
  sent.release();
  await expect.element(variable).toHaveAccessibleDescription("There is no such Secret");
});

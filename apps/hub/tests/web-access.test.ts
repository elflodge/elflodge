import path from "node:path";

import { getCurrentTools } from "@earendil-works/pi-ai";
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";

import { startSystem, submitJob } from "./harness.ts";
import { callTool, lastToolResult } from "./scripted-model.ts";

// pi-web-access, which the Runner's image ships, runs in the Runner's process, outside every job's
// sandbox, and the Runner holds it to jobs' network by routing it through the proxy that holds jobs'
// commands. The Runner installs the image's set of extensions from the registry, as it does when it
// starts.

/** A documentation address, which pi-web-access's own guard lets through and jobs' proxy refuses. */
const REFUSED = "192.0.2.1";

const system = startSystem();

beforeAll(async () => {
  // As Pi's catalog describes a model that takes tools mid-conversation, such as `kimi-k3`:
  // pi-web-access can start those with its loader, `web_enable`, in place of its tools.
  Object.assign(system.model.getModel(), {
    api: "openai-completions",
    compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolAdditions: true },
  });
  // pi-web-access sends a host `NO_PROXY` names past any proxy, so the Runner's must not reach it.
  vi.stubEnv("NO_PROXY", REFUSED);
  await system.start();
  await system.startRunner({
    extensions: { extensions: path.join(import.meta.dirname, "../../runner/extensions") },
  });
}, 300_000);
afterAll(async () => {
  await system.stop();
  vi.unstubAllEnvs();
});

// A fetch that took any route around the proxy would fail to connect instead of being refused.
test("fetch_content is refused what jobs' commands are refused, and a job not on a ChatGPT subscription has no web search", async () => {
  let tools: string[] = [];
  let fetched = "";
  system.model.setResponses([
    (context) => {
      tools = getCurrentTools(context.messages).map(({ name }) => name);
      return callTool("fetch_content", { url: `http://${REFUSED}/`, mode: "raw" });
    },
    (context) => {
      fetched = lastToolResult(context.messages).text;
      return callTool("web_search", { query: "anything" });
    },
    (context) =>
      callTool("submit_output", {
        value: { fetched, searched: lastToolResult(context.messages).text },
      }),
  ]);
  const client = await system.clientWithNewJobsKey();
  const { id } = await submitJob(client, {
    input: "Fetch the page.",
    outputContract: {
      schema: {
        type: "object",
        properties: { fetched: { type: "string" }, searched: { type: "string" } },
        required: ["fetched", "searched"],
      },
    },
  });
  await expect
    .poll(async () => (await client.jobs.get({ id })).status, { timeout: 60_000 })
    .toMatch(/^(succeeded|failed)$/);
  expect(await client.jobs.get({ id })).toMatchObject({
    status: "succeeded",
    output: {
      fetched: expect.stringContaining("Documentation addresses are blocked for jobs"),
      searched: expect.stringContaining("web_search is not available"),
    },
  });
  expect(tools).toContain("fetch_content");
  expect(tools).not.toContain("web_search");
  expect(tools).not.toContain("source_check");
}, 90_000);

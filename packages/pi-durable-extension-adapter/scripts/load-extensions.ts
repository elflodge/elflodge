import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";

import { prepareExtensions, startExtensionHost } from "../src/index.ts";

// Installs published extensions as an app would and opens each in a conversation of its own, to
// catch what the tests' small fixtures cannot: a real package that no longer installs, bundles or
// loads, as after a Pi update. It calls no tools and no models.

/** Each with what it exercises, to choose which to also try by hand after a change. */
const SOURCES = [
  // Copies of Pi's own providers, each with another stream.
  "npm:@onkernel/browser-loop@0.12.1",
  // Additions to the system prompt.
  "npm:@dietrichgebert/ponytail@5.3.3",
  // A tool that needs a UI, and tells the model there is none.
  "npm:@juicesharp/rpiv-ask-user-question@2.15.0",
  // State read back from the conversation after a restart.
  "npm:@juicesharp/rpiv-todo@2.15.0",
  // Events of a run, its tools and its end, also when closed right after the answer.
  "npm:@langchain/langsmith-pi-extension@0.2.1",
  // A `tool_call` handler that blocks the app's own tools.
  "npm:cc-safety-net@2.7.8",
  // Tools registered in `before_agent_start`, after loading.
  "npm:context-mode@2.1.7",
  // A provider whose own stream stays open while the model's tools run.
  "npm:pi-claude-bridge@0.13.0",
  // A provider object that fetches its models.
  "npm:pi-coralbricks-provider@1.0.61",
  // Native add-ons.
  "npm:pi-lens@4.4.11",
  // A provider that adds models after startup.
  "npm:pi-lmstudio@1.5.0",
  // A `systemPrompt` returned from `before_agent_start`, with what it remembers.
  "npm:pi-memory@0.4.2",
  // MCP tools, and a cycle of top-level awaits with TypeBox. It logs that it cannot read a
  // `package.json`, which does not stop it.
  "npm:pi-mcp-adapter@7.0.1",
  // MCP tools.
  "npm:pi-mcp-extension@1.14.5",
  // Large dependencies loaded at import; reads pages and PDFs.
  "npm:pi-web-access@0.47.0",
  // Small, for a quick run.
  "npm:pi-web-search@1.7.0",
];

const given = process.argv.slice(2);
const sources = given.length > 0 ? given : SOURCES;

const dir = await mkdtemp(path.join(tmpdir(), "load-extensions-"));
// Extensions read and write settings in the home directory; they get an empty one.
process.env.HOME = dir;
process.env.XDG_CONFIG_HOME = path.join(dir, ".config");

try {
  const prepared = await prepareExtensions({ sources, dir: path.join(dir, "extensions") });
  const problems = new Map<string, string[]>(sources.map((source) => [source, []]));
  for (const { source, message } of prepared.failures) problems.get(source)?.push(message);

  for (const source of new Set(prepared.extensions.map((extension) => extension.source))) {
    const found = problems.get(source) ?? [];
    const extensions = prepared.extensions.filter((extension) => extension.source === source);
    // A host each, so an extension that hangs or crashes is the only one it affects.
    const host = startExtensionHost({
      prepared: { ...prepared, extensions },
      restart: false,
      onError: (error) => found.push(`${error.event}: ${error.message}`),
      onWorkerExit: (error) => found.push(error.message),
    });
    const registry = createRegistry();
    const models = await ModelRuntime.create({ modelsPath: null, allowModelNetwork: false });
    const harness = await Harness.open(
      new MemoryStorage(),
      { models, registry, settings: { extensions: [] } },
      context,
    );
    try {
      const conversation = await harness.root(context);
      const attached = await host.attach(
        { harness, conversation, registry, models, cwd: dir },
        context,
      );
      found.push(...attached.errors.map((error) => error.message));
      await attached.close();
    } catch (error) {
      found.push(error instanceof Error ? error.message : String(error));
    } finally {
      await host.close();
      await harness.close(context);
      await models.dispose();
    }
  }

  for (const [source, found] of problems) {
    console.log(
      found.length === 0 ? `ok    ${source}` : `FAIL  ${source}\n      ${found.join("\n      ")}`,
    );
    if (found.length > 0) process.exitCode = 1;
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}

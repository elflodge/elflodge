# @elflodge/pi-durable-extension-adapter

Run Pi extensions on pi-durable, unchanged.

<img alt="A snail, a bouncer, an octopus, a walking eyeball and a to-do list crowd up to a startled blue adapter, which is plugged into a wall socket that is fast asleep." src="https://raw.githubusercontent.com/elflodge/elflodge/main/packages/pi-durable-extension-adapter/docs/banner.svg">

[Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) has extensions for web search, MCP servers, tracing and much more. [pi-durable](https://www.npmjs.com/package/@earendil-works/pi-durable) keeps an agent's conversations through a crash or restart, but it can't load those extensions and [leaves that to an adapter](https://github.com/earendil-works/pi/issues/10386). This package is one.

What an extension saves in the conversation is still there after a restart. Extensions run in worker threads, so a slow one doesn't block your app, and one that throws doesn't take it down.

## Quick start

In a pi-durable app, on Node 22.19 or later:

```sh
npm install @elflodge/pi-durable-extension-adapter
```

`storage`, `models`, `model` and `context` are the ones your app already has:

```ts
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { prepareExtensions, startExtensionHost } from "@elflodge/pi-durable-extension-adapter";

// Once, when your app starts. Sources are what `pi install` takes.
const prepared = await prepareExtensions({
  sources: ["npm:pi-web-access@0.47.0"],
  dir: "./pi-extensions",
});
const host = startExtensionHost({ prepared });

// Open your Harness with a registry you keep, and no extensions by default.
const registry = createRegistry();
const harness = await Harness.open(
  storage,
  { models, registry, settings: { extensions: [] } },
  context,
);
const conversation = await harness.root(context, { agent: { model } });

// For each conversation, before you submit to it.
const extensions = await host.attach(
  { harness, conversation, registry, models, cwd: process.cwd() },
  context,
);

// Submit to the conversation as usual: the model can now read web pages.

await extensions.close(); // when the conversation is done
await host.close(); // when your app stops, before the Harness
```

`prepared.failures` and `extensions.errors` list anything that didn't load. After a restart, attach again and the extensions pick up what they saved.

Some extensions need a little more:

- **They run commands:** pass `attach` an `env`, such as pi-durable's `NodeExecutionEnv`.
- **They handle prompts:** an `input` handler sees your prompts only if you call [`extensions.input()`](https://github.com/elflodge/elflodge/blob/main/packages/pi-durable-extension-adapter/docs/reference.md#attaching-and-closing) before you submit, and act on what it returns.
- **They add model providers:** give `Harness.open` and `attach` the same `ModelRuntime`, from `@earendil-works/pi-coding-agent`, as `models`.

Your editor shows every option. The [reference](https://github.com/elflodge/elflodge/blob/main/packages/pi-durable-extension-adapter/docs/reference.md) has the exact behaviour, including [what each Pi API does here](https://github.com/elflodge/elflodge/blob/main/packages/pi-durable-extension-adapter/docs/reference.md#pi-apis).

## Will my extension work?

Tools, event handlers and saved state work, with [a few exceptions](https://github.com/elflodge/elflodge/blob/main/packages/pi-durable-extension-adapter/docs/reference.md#what-doesnt-work). Tested so far:

- **Web:** [`pi-web-access`](https://www.npmjs.com/package/pi-web-access), [`pi-web-search`](https://www.npmjs.com/package/pi-web-search)
- **MCP:** [`pi-mcp-adapter`](https://www.npmjs.com/package/pi-mcp-adapter), [`pi-mcp-extension`](https://www.npmjs.com/package/pi-mcp-extension)
- **Models:** [`pi-claude-bridge`](https://www.npmjs.com/package/pi-claude-bridge), [`pi-lmstudio`](https://www.npmjs.com/package/pi-lmstudio)
- **Code:** [`pi-lens`](https://www.npmjs.com/package/pi-lens), [`context-mode`](https://www.npmjs.com/package/context-mode)
- **Guardrails:** [`cc-safety-net`](https://www.npmjs.com/package/cc-safety-net)
- **Tracing:** [`@langchain/langsmith-pi-extension`](https://www.npmjs.com/package/@langchain/langsmith-pi-extension)
- **Instructions and tasks:** [`@dietrichgebert/ponytail`](https://www.npmjs.com/package/@dietrichgebert/ponytail), [`@juicesharp/rpiv-todo`](https://www.npmjs.com/package/@juicesharp/rpiv-todo)

## Limits

- **No sandbox.** As in Pi, an extension can do anything your app can. Install only ones you trust.
- **No UI.** Commands, shortcuts and dialogs do nothing.
- **No extensions that start Pi themselves,** such as `pi-subagents`, or that reroute model requests by patching `fetch`, such as `billion-context`.

## Who makes this

This package comes from [Elflodge](https://elflodge.com), which runs hundreds of Pi agents unattended on your own machine and uses it to give them extensions.

MIT licence.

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

Most tools, event handlers and saved state work as in Pi, with [a few exceptions](https://github.com/elflodge/elflodge/blob/main/packages/pi-durable-extension-adapter/docs/reference.md#what-doesnt-work). Only these have been tested:

| Extension                                                                                                | Version | What it did                                                              |
| -------------------------------------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------ |
| [`@dietrichgebert/ponytail`](https://www.npmjs.com/package/@dietrichgebert/ponytail)                     | 5.3.3   | Gave the model its instructions                                          |
| [`@juicesharp/rpiv-ask-user-question`](https://www.npmjs.com/package/@juicesharp/rpiv-ask-user-question) | 2.15.0  | Told the model there is no UI to ask in                                  |
| [`@juicesharp/rpiv-todo`](https://www.npmjs.com/package/@juicesharp/rpiv-todo)                           | 2.15.0  | Kept its tasks through a restart                                         |
| [`@langchain/langsmith-pi-extension`](https://www.npmjs.com/package/@langchain/langsmith-pi-extension)   | 0.2.1   | Traced model and tool calls to a stand-in for LangSmith                  |
| [`cc-safety-net`](https://www.npmjs.com/package/cc-safety-net)                                           | 2.7.8   | Blocked `git reset --hard`                                               |
| [`context-mode`](https://www.npmjs.com/package/context-mode)                                             | 2.1.7   | Ran JavaScript, with its tools offered from the second request           |
| [`pi-claude-bridge`](https://www.npmjs.com/package/pi-claude-bridge)                                     | 0.13.0  | Served two conversations at once, with Claude simulated                  |
| [`pi-lens`](https://www.npmjs.com/package/pi-lens)                                                       | 4.4.11  | Reported a syntax error                                                  |
| [`pi-lmstudio`](https://www.npmjs.com/package/pi-lmstudio)                                               | 1.5.0   | Found and ran models on a stand-in for LM Studio                         |
| [`pi-mcp-adapter`](https://www.npmjs.com/package/pi-mcp-adapter)                                         | 7.0.1   | Called a local MCP server, after logging a harmless `package.json` error |
| [`pi-mcp-extension`](https://www.npmjs.com/package/pi-mcp-extension)                                     | 1.14.5  | Called a local MCP server                                                |
| [`pi-web-access`](https://www.npmjs.com/package/pi-web-access)                                           | 0.47.0  | Fetched web pages and read PDFs                                          |
| [`pi-web-search`](https://www.npmjs.com/package/pi-web-search)                                           | 1.7.0   | Loaded and registered its tools                                          |

## Limits

- **No sandbox.** As in Pi, an extension can do anything your app can. Install only ones you trust.
- **No UI.** Commands, shortcuts and dialogs do nothing.
- **No extensions that start Pi themselves,** such as `pi-subagents`, or that reroute model requests by patching `fetch`, such as `billion-context`.
- **Native crashes are still crashes.** One inside a native add-on ends your whole process.
- **Interrupted tools don't run again.** If your process dies during an extension's tool call, pi-durable won't repeat it.

## Who makes this

This package comes from [Elflodge](https://elflodge.com), which runs hundreds of Pi agents unattended on your own machine and uses it to give them extensions. You don't need Elflodge to use it. The package isn't part of Pi.

MIT licence.

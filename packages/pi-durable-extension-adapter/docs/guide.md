# Guide

You have the [quick start](../README.md#quick-start) running. Here is how to do the next things, and which Pi APIs extensions can use.

## Let extensions run commands

Pass `attach` an `env`. Extensions' `pi.exec` calls run in it:

```ts
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";

const cwd = process.cwd();
const extensions = await host.attach(
  { harness, conversation, registry, models, cwd, env: new NodeExecutionEnv({ cwd }) },
  context,
);
```

A sandboxed `env` doesn't contain the extension itself, which can still read files and start programs on its own.

## Let extensions see prompts

Some extensions rewrite a prompt, or answer it themselves. Show it to them before you submit it:

```ts
const input = await extensions.input(prompt);
if (input.action !== "handled") {
  const content = input.action === "transform" ? input.text : prompt;
  await conversation.submit({ type: "input", content }, context);
}
```

## Let extensions add models

Use Pi's `ModelRuntime` for `models`, in both `Harness.open` and `attach`:

```ts
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

const models = await ModelRuntime.create();
```

Some extensions fetch their list of models. Ask for it after `attach`, and again after a [crash](#when-an-extension-crashes):

```ts
await models.refresh({ allowNetwork: true });
```

Conversations on one `ModelRuntime` share its providers, with their URLs and credentials. To keep them apart, give each conversation its own Harness and `ModelRuntime`.

If requests must always go through a gateway, set it up in your app, not in an extension. When an extension that set one up crashes, requests use your app's own settings for that provider until it is back. An extension that brings a whole provider object can't replace a provider your app registered: `attach` reports it in `errors`.

## Use MCP servers

**Your app's own servers** connect to pi-durable directly, without this adapter, through Pi's MCP client (`npm install @earendil-works/pi-mcp`). All conversations share one connection:

```ts
import { defineExtension, defineTool, Harness } from "@earendil-works/pi-durable";
import {
  createMcpToolName,
  isMcpInputSchemaDeclarable,
  McpClient,
  normalizeMcpInputSchema,
  StreamableHttpTransport,
  toMcpModelContent,
} from "@earendil-works/pi-mcp";

// Once, when your app starts. For a server that runs as a local program, use StdioTransport.
const client = new McpClient({ name: "my-app", version: "1.0.0" });
await client.connect(new StreamableHttpTransport({ url: "https://example.com/mcp" }));

const tools = (await client.listTools())
  // Model APIs can refuse every request that offers a tool with a parameter like `$filter`.
  .filter((tool) => isMcpInputSchemaDeclarable(tool.inputSchema))
  .map((tool) =>
    defineTool({
      name: createMcpToolName("docs", tool.name),
      description: tool.description ?? tool.name,
      parameters: normalizeMcpInputSchema(tool.inputSchema),
      execute: async (args: Record<string, unknown>, _api, context) => {
        const result = await client.callTool(tool.name, args, { signal: context.abortSignal });
        const output = await toMcpModelContent("docs", result);
        return { output, isError: result.isError === true };
      },
    }),
  );

// Every conversation of this Harness gets the tools.
const docs = defineExtension({ name: "docs", tools });
registry.install(docs);
const harness = await Harness.open(
  storage,
  { models, registry, settings: { extensions: [docs] } },
  context,
);

await client.close(); // when your app stops, after the Harness
```

If the connection drops, connect a new client and build the tools again.

**Servers that an extension brings**, with `registerMcpServer`, need two more things. One is Pi's MCP extension, in a file you add to `sources`:

```ts
// mcp.ts
import { createMcpExtension } from "@earendil-works/pi-coding-agent";

// Only the servers extensions bring, not those in your own mcp.json.
export default createMcpExtension({ loadConfig: () => ({ servers: [], errors: [] }) });
```

The other is code mode, which the model calls their tools from (`npm install @earendil-works/pi-codemode`). Install it in your registry and settings, like `docs` above:

```ts
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";

const codemode = createCodemodeExtension({ sandbox: new CodemodeSandbox() });
```

Each conversation connects separately, just after `attach`, so its first message can miss these tools. Servers that need a browser sign-in don't work.

## Use subagents

A subagent is also offered its parent's extension tools, but those only work once you attach it too. To run it without extensions instead:

```ts
await child.configure({ extensions: null, model }, context);
```

## When an extension crashes

The host starts the extensions again on a new worker, and the conversation goes on. What they saved is there; what they held in memory is gone, such as a list of models they fetched. `onWorkerExit` is called once they are back, so you can ask for it again:

```ts
const host = startExtensionHost({
  prepared,
  onWorkerExit(error) {
    console.error(error);
    void models.refresh({ allowNetwork: true });
  },
});
```

If they can't start again, `attach`'s `onLost` is called, so you can fail the job or carry on without them. If one of them handles `tool_call`, every tool call is blocked until you close the conversation's extensions.

## Pi APIs

Anything not listed does nothing or throws an error.

### What works

- **Tools:** `registerTool`, `getActiveTools`, `setActiveTools`, `getAllTools`, and `registerMcpServer` with [Pi's MCP extension](#use-mcp-servers)
- **Tool events:** `tool_call` and `tool_result`, which can block or change any tool call, your app's own included, and `tool_execution_start`, `tool_execution_update`, `tool_execution_end`
- **Requests:** `context`, `context_with_system`, `before_provider_request`
- **Runs:** `before_agent_start`, which can add messages and system prompt text, and `input`, `agent_start`, `turn_start`, `message_end`, `turn_end`, `agent_end`, `agent_settled`, and `agent_before_settle`, which can send the agent back to work
- **Sessions:** `session_start`, `session_shutdown`, `session_before_compact`, `session_compact`, `session_compact_failed`
- **State and messages:** `appendEntry`, `sendMessage`, `sendUserMessage`, and everything `ctx.sessionManager` reads, for a session without a file, name or labels
- **Models:** `registerProvider` with settings or a provider object, `refreshModels`, `unregisterProvider`, `ctx.model`, `ctx.thinkingLevel`, `setModel`, `getThinkingLevel`, `setThinkingLevel`, `model_select`, `thinking_level_select`, and `ctx.modelRegistry` to look up models and credentials, but not to call models
- **The rest:** `exec`, `events`, `registerFlag`, `getFlag`, `ctx.cwd`, `ctx.compact()`, `ctx.abort()`, `ctx.isIdle()`, `ctx.getContextUsage()`

### What differs from Pi

- **System prompt:** a returned `systemPrompt` can add to your app's prompt, but not replace it.
- **Tools changed in `before_agent_start`** are offered from the next request.
- **`prepareArguments`** runs after the arguments are validated, so it can't supply a missing required field.
- **Module-level state** is shared by the conversations on a worker. Keep a conversation's state inside the extension's factory.
- **`message_end`** runs for the model's responses only. What `message_end` and `turn_end` handlers return is ignored.
- **`agent_before_settle`** isn't called when a run fails or is aborted, and can add messages but not compact or edit the context. pi-durable's `maxTurns` starts over each time it continues, so set a budget of your own.
- **`agent_before_settle`** and **`agent_settled`** run at the end of every run, even when more input is queued. Pi works through the queue first.
- **`ctx.compact()`** never calls `onComplete` or `onError`. Use `session_compact` and `session_compact_failed` instead.

### What doesn't work

- Commands, shortcuts, dialogs and other UI
- Session names, labels and `ctx.shutdown()`
- `appendUsage`
- Virtual models
- Signing in to a provider an extension adds, and its own image generation, classifiers, model filters or deferred responses. A copy of one of Pi's providers keeps Pi's.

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

Conversations on one `ModelRuntime` share its providers, with their URLs and credentials. To keep them apart, give each conversation its own Harness and `ModelRuntime`.

If requests must always go through a gateway, set it up in your app, not in an extension. When an extension that set one up crashes, requests use your app's own settings for that provider until it is back.

## Use MCP servers

Connect your app's own MCP servers to pi-durable directly, with Pi's MCP client (`npm install @earendil-works/pi-mcp`). One connection then serves every conversation:

```ts
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import {
  createMcpToolName,
  isMcpInputSchemaDeclarable,
  McpClient,
  normalizeMcpInputSchema,
  StreamableHttpTransport,
  toMcpModelContent,
} from "@earendil-works/pi-mcp";

const client = new McpClient({ name: "my-app", version: "1.0.0" });
await client.connect(new StreamableHttpTransport({ url: "https://example.com/mcp" }));

// Model APIs can refuse every request that offers a tool with a parameter like `$filter`.
const usable = (await client.listTools()).filter((tool) =>
  isMcpInputSchemaDeclarable(tool.inputSchema),
);
const tools = usable.map((tool) =>
  defineTool({
    name: createMcpToolName("docs", tool.name),
    description: tool.description ?? tool.name,
    parameters: normalizeMcpInputSchema(tool.inputSchema),
    execute: async (args: Record<string, unknown>, _api, context) => {
      const result = await client.callTool(tool.name, args, { signal: context.abortSignal });
      return { output: await toMcpModelContent("docs", result), isError: result.isError === true };
    },
  }),
);
const docs = defineExtension({ name: "docs", tools });
```

Install it with `registry.install(docs)`, and open your Harness with `settings: { extensions: [docs] }`. For a server that runs as a local program, use `StdioTransport` instead. Call `await client.close()` when your app stops. This doesn't reconnect: if the connection closes, calls fail until you build the tools again with a new client.

### Servers that extensions bring

An extension that calls `registerMcpServer` needs Pi's own MCP extension beside it. Save this as `mcp.ts` and add `"./mcp.ts"` to `sources`:

```ts
import { createMcpExtension } from "@earendil-works/pi-coding-agent";

// Only the servers extensions register, not those in your own mcp.json.
export default createMcpExtension({ loadConfig: () => ({ servers: [], errors: [] }) });
```

By default the model calls their tools from pi-durable's code mode, so add that too (`npm install @earendil-works/pi-codemode`), installed the same way as `docs`:

```ts
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";

const codemode = createCodemodeExtension({ sandbox: new CodemodeSandbox() });
```

The servers connect after `attach` returns, so a message sent straight away can miss them. Each conversation opens its own connections and starts its own copy of a local server. Servers that need you to sign in with `/mcp login`, such as Postman's, offer no tools, since commands don't run here.

## Use subagents

A subagent is also offered its parent's extension tools, but those only work once you attach it too. To run it without extensions instead:

```ts
await child.configure({ extensions: null, model }, context);
```

## When an extension crashes

The host starts the extensions again on a new worker, and the conversation goes on. What they saved is there; what they held in memory is gone.

If they can't start again, `attach`'s `onLost` is called, so you can fail the job or carry on without them. If one of them handles `tool_call`, every tool call is blocked until you close the conversation's extensions.

## Pi APIs

Anything not listed does nothing or throws an error.

### What works

- **Tools:** `registerTool`, `getActiveTools`, `setActiveTools`, `getAllTools`, and `registerMcpServer` with [Pi's MCP extension](#servers-that-extensions-bring)
- **Tool events:** `tool_call` and `tool_result`, which can block or change any tool call, your app's own included, and `tool_execution_start`, `tool_execution_update`, `tool_execution_end`
- **Requests:** `context`, `context_with_system`, `before_provider_request`
- **Runs:** `input`, `before_agent_start`, `agent_start`, `turn_start`, `message_end`, `turn_end`, `agent_end`, `agent_settled`
- **Sessions:** `session_start`, `session_shutdown`, `session_before_compact`, `session_compact`, `session_compact_failed`
- **State and messages:** `appendEntry`, `sendMessage`, `sendUserMessage`, and `ctx.sessionManager`'s `getBranch`, `getEntries`, `getEntry`, `getLeafId`, `getSessionId` and `getCwd`
- **Models:** `registerProvider(name, config)`, `unregisterProvider`, `ctx.model`, `ctx.thinkingLevel`, `setModel`, `getThinkingLevel`, `setThinkingLevel`, `model_select`, `thinking_level_select`, and `ctx.modelRegistry` to look up models and credentials, but not to call models
- **The rest:** `exec`, `events`, `registerFlag`, `getFlag`, `ctx.cwd`, `ctx.compact()`, `ctx.abort()`, `ctx.isIdle()`, `ctx.getContextUsage()`

### What differs from Pi

- **System prompt:** an extension that returns a `systemPrompt` can add text before or after the prompt it was shown, but not change that prompt. Anything else is ignored and reported to `onError`.
- **Tools changed in `before_agent_start`** are offered from the next request.
- **`prepareArguments`** runs after the arguments are validated, so it can't supply a missing required field. Lists and objects sent as JSON text are usually repaired before that.
- **Module-level state** is shared by the conversations on a worker. Keep a conversation's state inside the extension's factory.
- **`message_end`** runs for the model's responses only. What `message_end` and `turn_end` handlers return is ignored.
- **`agent_settled`** runs after every run, even when more input is queued.
- **`ctx.compact()`** never calls `onComplete` or `onError`. Use `session_compact` and `session_compact_failed` instead.

### What doesn't work

- Commands, shortcuts, dialogs and other UI
- Session names, labels and `ctx.shutdown()`
- `appendUsage`
- Provider objects, virtual models, provider sign-in, image generation and model discovery (`refreshModels`)

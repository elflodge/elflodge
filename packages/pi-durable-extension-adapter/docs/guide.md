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

## Use subagents

A subagent starts with its parent's tools, but they only work once you attach it too. To run it without extensions instead:

```ts
await child.configure({ extensions: null, model }, context);
```

## Close and come back

Close a conversation's extensions once its answer is in. If more input is queued, wait for it with `conversation.waitForIdle(context)` first. When your app stops, close the host, then the Harness.

After a restart, attach again. Extensions get `session_start` with reason `resume` and find what they saved.

## When an extension crashes

The host starts the extensions again on a new worker, and the conversation goes on. What they saved is there; what they held in memory is gone.

If they can't start again, `attach`'s `onLost` is called, so you can fail the job or carry on without them. If one of them guards tool calls, those calls are blocked from then on.

## Keep installs steady

- Pin npm versions, as in `npm:pi-web-access@0.47.0`.
- Keep `dir` between starts, so packages are installed once. Give each running process its own.
- Call `prepareExtensions` once per process.

## Pi APIs

### What works

- **Tools:** `registerTool`, `getActiveTools`, `setActiveTools`, `getAllTools`
- **Tool events:** `tool_call` and `tool_result`, which can block or change any tool call, your app's own included, and `tool_execution_start`, `tool_execution_update`, `tool_execution_end`
- **Requests:** `context`, `context_with_system`, `before_provider_request`
- **Runs:** `input`, `before_agent_start`, `agent_start`, `turn_start`, `message_end`, `turn_end`, `agent_end`, `agent_settled`
- **Sessions:** `session_start`, `session_shutdown`, `session_before_compact`, `session_compact`, `session_compact_failed`
- **State and messages:** `appendEntry`, `sendMessage`, `sendUserMessage`, and `ctx.sessionManager`'s `getBranch`, `getEntries`, `getEntry` and `getLeafId`
- **Models:** `registerProvider(name, config)`, `setModel`, `setThinkingLevel`, `ctx.modelRegistry`
- **The rest:** `exec`, `events`, `registerFlag`, `getFlag`, `ctx.compact()`, `ctx.abort()`, `ctx.isIdle()`, `ctx.getContextUsage()`

### What differs from Pi

- **System prompt:** pi-durable builds it, so a `systemPrompt` returned from `before_agent_start` is ignored. Add to it with `sections`, `appendSystemPrompt` or `promptGuidelines`.
- **Tools changed in `before_agent_start`** are offered from the next request.
- **Arguments** are validated before `prepareArguments` runs, so it can't repair a call that doesn't match the schema.
- **Module-level state** is shared by the conversations on a worker. Keep a conversation's state inside the extension's factory.
- **`agent_settled`** runs after every run, even when more input is queued.

### What doesn't work

- Commands, shortcuts, dialogs and other UI
- Session names, labels and `ctx.shutdown()`
- `appendUsage`
- Provider objects, virtual models, provider sign-in, image generation and model discovery (`refreshModels`)

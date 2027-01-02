# Reference

Exact behaviour, for when you need it. To get started, read the [README](../README.md). Every option is described in the package's types, which your editor shows.

- [Preparing extensions](#preparing-extensions)
- [Attaching and closing](#attaching-and-closing)
- [Subagents and forks](#subagents-and-forks)
- [Errors and time limits](#errors-and-time-limits)
- [When a worker exits](#when-a-worker-exits)
- [Model providers](#model-providers)
- [Pi APIs](#pi-apis)

## Preparing extensions

`prepareExtensions` installs the packages with Pi's own package manager and bundles them.

- **Pin npm versions.** An unpinned source installs whatever is latest at the time. npm sources need `npm` on the machine.
- **Keep `dir` between starts,** and use it from one process at a time. Pi reuses the packages in it while the sources stay the same.
- **Call it once per process.** Every call builds the bundle again, in about a second, so a second call would replace the files a running host's workers load.
- **It runs in a child process,** which takes several hundred MiB for a few extensions and gives them back when it exits.
- **Files it writes:** each extension installed in `dir` gets an entry beside its source, `<name>.pi-durable-extension-adapter.mjs`. Everything else that is built goes in `dir/bundle`.
- **Every extension runs on one Pi version,** the one this package pins and is tested with. `pi-ai`, `pi-agent-core`, `pi-coding-agent`, `pi-tui` and TypeBox come from that copy. A new Pi release reaches extensions through a release of this package.

Extensions then run in worker threads, two at most by default. Each worker loads an extension's code once, and each conversation gets its own instance. State an extension keeps in its factory belongs to one conversation, while module-level state is shared by every conversation on the worker. In Pi, one session has the process to itself.

In November 2026, with pi-durable 1.5.1, two workers with 50 conversations attached, each with `pi-web-access` and `pi-web-search`, added 74 MiB to the process.

## Attaching and closing

- **`settings.extensions` must be set on the Harness.** It lists the extensions conversations select by default: yours, or none. Without it, pi-durable selects every installed extension, so every conversation would get every other's, and `attach` fails.
- **Each conversation is offered only its own extensions' tools.** `attach` installs a pi-durable extension named `pi-durable-extension-adapter:<conversation ID>` and adds it to the conversation's selection. `close` uninstalls it.
- **A registry serves one Harness and one host,** and a conversation can be attached once at a time.
- **`extensions.input()` runs the `input` handlers** before you submit. They can leave the prompt alone (`continue`), replace its text and images (`transform`), or answer it themselves (`handled`), in which case you submit nothing:

  ```ts
  const input = await extensions.input(prompt);
  if (input.action !== "handled") {
    const content = input.action === "transform" ? input.text : prompt;
    await conversation.submit({ type: "input", content }, context);
  }
  ```

- **An attached conversation keeps your process alive** until you close its extensions or the host.
- **Close before the Harness,** since handlers still read and write as they end. `host.close()` closes the extensions of every attached conversation and stops the workers.
- **After a restart, attach again.** The extensions get `session_start` with reason `resume` and read the entries they saved.

You can call `close` right after `submission.wait()` or `conversation.abort(context)`. The extensions still get the run's `agent_end` and `agent_settled` before `session_shutdown`, even while your app's own `afterRun` tasks hold the answered run.

`close` doesn't wait for a run still under way, which goes on without the extensions, where Pi would abort it first. Nor does it wait for queued input or child conversations. To let those finish, await `conversation.waitForIdle(context)` first.

## Subagents and forks

A conversation created from an attached one, such as a subagent's, is offered the same tools, but its calls to them fail. Attach it too, or give it your default extensions back, with one of your app's models if it was using an extension's:

```ts
await child.configure({ extensions: null, model }, context);
```

## Errors and time limits

- **What didn't load:** `prepared.failures` lists sources that couldn't be installed or bundled, or that have no extension. `extensions.errors` lists extensions that failed to load for this conversation, flags that weren't set, and provider registrations the adapter refused. The other extensions work without them.
- **A handler that throws** doesn't end the conversation, as in Pi. `onError` gets the extension, the event, the message and the stack.
- **`attach` has 10 seconds** to load the extensions and run their `session_start` handlers. Past that it fails.
- **`close` has two limits of 10 seconds:** one for the `agent_end`, `agent_settled`, `session_compact` and `session_compact_failed` handlers under way, then one for loading and the `session_shutdown` handlers. Past a limit it goes on, and what the handlers do after it returns is dropped.
- **Tool calls and other handlers have no limit.** A handler's synchronous work holds up the other conversations on its worker.

## When a worker exits

A worker exits when an extension throws an uncaught error, calls `process.exit()` or fills the worker's heap. Your app goes on. Only a crash inside a native add-on ends the whole process.

1. Tool calls and model requests running in the worker fail with the reason.
2. The host opens the extensions of that worker's conversations on another worker, with `session_start` reason `resume`. What they kept in memory is lost, and they register their providers again.
3. If they fail to open again, or `restart` is false, the conversation goes on without them. Their tools fail, and if they handle `tool_call`, every tool call is blocked, as in Pi when such a handler fails.

To act on a conversation that lost its extensions, for instance to fail a job, pass `onLost` to `attach`.

If an extension points one of your app's providers at a gateway, requests can go to your app's own endpoint until the extension is back. If they must not, register the gateway in your app instead.

## Model providers

Extensions can add models, or change a provider's settings such as its base URL, when you give `Harness.open` and `host.attach` the same Pi `ModelRuntime` as `models`. With other `models`, `registerProvider` throws and the rest of the extension works.

A provider can use one of Pi's built-in APIs, whose requests are made in your app, or its own `streamSimple` function, which runs in the worker and can keep a query open across tool calls. Cancelling a run cancels its requests.

**Conversations on one `ModelRuntime` share its providers.** If one extension changes a provider's URL or credentials, another conversation's next request uses them too. When conversations need settings of their own, give each its own Harness and `ModelRuntime`.

- Configure your app's providers before attaching. An extension that registers one of their names replaces it until the last conversation that registered it closes. One added with `registerNativeProvider` can't be replaced.
- An extension with its own `streamSimple` should use a provider name of its own, and register it in every conversation. To check first, use `ctx.modelRegistry.getProvider(name)`: `find` and `getAll` also show other conversations' models.
- If your app calls the runtime itself, pass the conversation's provider session ID as `sessionId`, and a signal that you abort once the exchange is done. Read the ID with `harness.snapshot(ProviderDoc, conversationId, context)`.

## Pi APIs

Pi's own loader and runner load extensions and call their handlers, so handler order, how results combine and how one failing handler is kept from the others are Pi's. What differs is below.

### Tools

- `registerTool` works, with `prepareArguments`, `executionMode`, `exposure`, `defaultActive`, `promptSnippet` and `promptGuidelines`. Cancelling a call cancels it in the extension too. Tools can be registered after loading.
- Tools that Pi wouldn't activate at registration are deferred.
- pi-durable validates arguments before `prepareArguments` runs. Arrays and objects sent as JSON text are parsed first, but a `prepareArguments` that renames fields or fills in required ones can't rescue arguments that fail validation.
- `tool_call` and `tool_result` run for every tool call, your app's tools included, and can block a call or change its arguments or result. `tool_result` also runs for calls pi-durable rejects, such as an unknown tool, where Pi doesn't.
- `tool_execution_start` and `tool_execution_end` run for every call, rejected ones included. `tool_execution_update` runs for partial results of extensions' tools, which aren't kept. What their handlers return is ignored.
- `getActiveTools`, `setActiveTools` and `getAllTools` work. A change applies from the next request.

### Messages and saved state

- `appendEntry` and `ctx.sessionManager`'s `getBranch`, `getEntries`, `getEntry` and `getLeafId` read and write the conversation's journal, and a read sees a write made just before it. Data is stored as JSON: a value `JSON.stringify` rejects, such as a BigInt, throws, and one it leaves out, such as a function, isn't saved.
- `sendMessage`, `sendUserMessage`, `ctx.compact()` and `ctx.abort()` act on the conversation. `sendUserMessage` goes through the `input` handlers, with source `extension`.
- While the conversation is busy, `sendUserMessage`, or `sendMessage` with `triggerTurn`, steers the run with `deliverAs: "steer"` and is queued as a follow-up otherwise. `sendMessage` without `triggerTurn` is written to the conversation and starts nothing.
- What is sent after `close` is dropped.

### Requests and models

- `context`, `context_with_system` and `before_provider_request` can change a request's messages or payload.
- `ctx.model`, `setModel`, `getThinkingLevel`, `setThinkingLevel`, `model_select` and `thinking_level_select` work as in Pi. `setModel` switches only to a model with credentials.
- `ctx.modelRegistry` has `find`, `getAll`, `getAvailable`, `getProvider`, `hasConfiguredAuth`, `getApiKeyAndHeaders`, `getProviderAuth` and `getApiKeyForProvider`. `getProvider` gives the ID, name and base URL.
- `registerProvider(name, config)` and `unregisterProvider(name)` work as [Model providers](#model-providers) says.
- `ctx.getContextUsage()` measures the context as pi-durable does to decide when to compact. On a new conversation and right after a compaction, its tokens are unknown until the next request.

### Runs

- `before_agent_start` and `agent_start` run once per run, at its first request. A run your app continues after a failure gets `agent_start` only, as in Pi.
- A follow-up placed after an answer starts a run of its own. In Pi it stays in the same one.
- What `before_agent_start` handlers add with `sections`, `appendSystemPrompt` and `promptGuidelines` goes into each of the run's requests, also after a restart. A message they return goes with the first request, and a changed `selectedTools` applies from the next.
- A returned `systemPrompt` is ignored, because pi-durable builds the prompt. In these handlers `ctx.getSystemPrompt()` shows the prompt Pi would build. Elsewhere it is empty.
- `turn_start`, `message_end`, `turn_end`, `agent_end` and `agent_settled` are for watching: what handlers return is ignored. `message_end` is for the model's messages only.
- `agent_end` and `agent_settled` follow every run, also one that failed or was aborted. Pi sends `agent_settled` only once nothing more will run. A retry stays in the run.
- The next request waits for the `agent_end` and `agent_settled` handlers. `conversation.waitForIdle` doesn't.

### Compaction

- `session_before_compact` can return `cancel` to decline, or a `compaction` whose `summary` replaces pi-durable's. Its `tokensBefore`, `details` and `usage` are saved as JSON. Its `firstKeptEntryId` is ignored.
- `session_compact` runs once a summary is placed, whoever asked for the compaction.
- `session_compact_failed` runs when a compaction ends without a summary, with the reason in `errorMessage` or `aborted` true. As in Pi, it also runs when a response overflows again after an overflow compaction. With a virtual model it doesn't.
- The next request waits for the handlers of the last two.

### Session and other APIs

- `session_start` runs on `attach`, with reason `resume` if the conversation has entries already. `session_shutdown` runs on `close`, which keeps what the handlers write and then releases what providers hold for the session, such as a connection.
- `exec` runs in the `env` you give `attach`, with Pi's `cwd` (by default `ctx.cwd`), `timeout`, `signal` and `maxBuffer`. Without an `env` it throws. An extension that reads files or starts programs itself doesn't go through `env`, so a sandboxed `env` doesn't contain it.
- `events` is shared by one conversation's extensions. `registerFlag` and `getFlag` work, with values from `attach`'s `flags`.

### What doesn't work

- **Accepted and unused:** commands, shortcuts, renderers and UI, as in Pi's print mode (`ctx.hasUI` is false). So are session names, labels, `ctx.shutdown()`, and handlers for other events, such as `session_tree` and `message_update`.
- **Refused:** `registerProvider(provider)` with a provider object, `registerVirtualModel`, provider OAuth, image generation, prompt classifiers, model discovery (`refreshModels`) and `getDefaultModelId`. At load they are reported in `extensions.errors` and the extension keeps the rest. Later they throw.
- **`appendUsage` throws,** so usage from another session isn't added to the conversation's totals.
- `billion-context` doesn't work when it patches `fetch`: a patch in a worker sees only that worker's requests, and built-in model APIs make theirs in your app.
- If your process dies during an extension's tool call, pi-durable doesn't run the call again.
- Any other Pi API does nothing or throws an error saying it isn't supported.

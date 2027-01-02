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
- **Files it writes:** each extension installed in `dir` gets an entry beside its source, `<name>.pi-durable-extension-adapter.mjs`. Everything else that is built goes in `dir/bundle`, so nothing is written beside a local extension outside `dir`.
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

A conversation created from an attached one starts with its selection. It is offered the same tools, but its calls to them fail until you do one of these:

- **Attach it.** Its own extensions replace the inherited ones.
- **Give it the default selection back.** If its model comes from one of those extensions, give it one of your app's models too:

```ts
await child.configure({ extensions: null, model }, context);
```

Requests to a provider that the original's extensions serve with a [custom stream](#model-providers) fail as well, because a fork gets a provider session of its own.

## Errors and time limits

- **What didn't load:** `prepared.failures` lists sources that couldn't be installed or bundled, or that have no extension. `extensions.errors` lists extensions that failed to load for this conversation, flags that weren't set, and provider registrations the adapter refused. The other extensions work without them.
- **A handler that throws** doesn't end the conversation, as in Pi. `onError` gets the extension, the event, the message and the stack.
- **`attach` has 10 seconds** to load the extensions and run their `session_start` handlers. Past that it fails.
- **`close` has two limits of 10 seconds:** one for the `agent_end`, `agent_settled`, `session_compact` and `session_compact_failed` handlers under way, then one for loading and the `session_shutdown` handlers. Past a limit it goes on, and what the handlers do after it returns is dropped.
- **Tool calls and other handlers have no limit.** A handler's synchronous work holds up the other conversations on its worker.

## When a worker exits

A worker exits when an extension throws an uncaught error, calls `process.exit()` or fills the worker's heap. Your app goes on.

1. Tool calls and model requests running in the worker fail with the reason.
2. The host opens the extensions of that worker's conversations on another worker, with `session_start` reason `resume`. What they kept in memory is lost.
3. If they fail to open again, or `restart` is false, the conversation is **lost**: it goes on without its extensions, and their tools fail. If they handle `tool_call`, every tool call is blocked, because the host can't tell a handler that guards calls from one that only watches.

To act on a lost conversation, for instance to fail a job, pass `onLost` to `attach`. The host's `onWorkerExit` gets the IDs of all reopened and lost conversations. IDs are unique only within one Harness, so with several Harnesses on one host, use `onLost`.

Providers that extensions registered go when the worker exits. They come back as reopened extensions register them again, and are gone for good from a lost conversation:

- A request in flight fails, and pi-durable's retry policy applies. Without a retry, the run ends with reason `model_error`.
- Until the extensions have registered again, a run that needs one of their models ends with `no_model`, or with `model_error` if other conversations still serve that provider with streams of their own.
- A provider registered from a handler, rather than at load or in `session_start`, comes back once that handler runs again.
- **If extensions change one of your app's providers,** such as its base URL, and no other conversation has a registration under it, the change goes too. Until it is registered again, requests can go to your app's endpoint with your app's credentials. If that must never happen, make the gateway your app's own registration, or give that provider no credentials.
- If another conversation does have a registration under that provider, the settings stay as merged, the exited extension's endpoint and credentials included.
- If the exited conversation had the provider's last stream while another conversation keeps settings alone under it, the reopened stream is refused until that other conversation closes.

## Model providers

Extensions can add models, or change a provider's settings such as its base URL, when you give `Harness.open` and `host.attach` the same Pi `ModelRuntime` as `models`.

With other `models`, such as `builtinModels()`, tools and events work as before and `registerProvider` throws. At load, that error is in `extensions.errors` and the extension keeps the rest. Later, in a handler or after a worker exit, it goes to `onError`.

A provider can use one of Pi's built-in APIs, whose requests are made in your app, or its own `streamSimple` function. That custom stream runs in the worker, in the conversation that registered it, so it can keep a query open across tool calls. Cancelling a run cancels its requests, including a query kept open while a tool runs.

### Providers are shared

Conversations on one `ModelRuntime` share provider settings and model lists. **If one extension changes a provider's URL or credentials, another conversation's next request can send its prompt there.** A registration with a `models` list replaces the list for everyone. That happens again when an extension opens in a conversation attached later, or reopens after a worker exit. A conversation whose model is gone ends its next run with `no_model`.

When conversations need settings of their own, give each its own Harness and `ModelRuntime`.

### Your app's own providers

- Configure them before attaching extensions.
- An extension that registers one of their names replaces it for every conversation. Yours is back when the last attachment that registered it closes.
- A provider added with `registerNativeProvider` can't be replaced: the extension's registration is refused.
- To take a provider back while extensions have it, unregister it and then register it in full. A partial registration merges into the extensions' one, custom stream included. Later registrations by extensions under that name then throw, and when they close, the provider stays as your app left it.

### Writing an extension that registers a provider

- **Give a provider with a custom stream a name of its own.** A conversation that didn't register the stream fails its requests to the provider's models of that API with "No attached conversation … has a stream registered". Models of another API go to Pi's stream for that API.
- **With a custom stream, guard registration with `ctx.modelRegistry.getProvider(name)`.** It shows a custom stream only to the conversation that registered it. `find` and `getAll` also list other conversations' models, so an extension guarded by them skips registering and its requests fail.
- **With settings alone, register unconditionally.** A guard would find another conversation's registration, and that one goes when its conversation closes.
- **Streams and settings-only registrations don't mix under one name.** Adding a stream to a provider another conversation registered with settings alone throws, unless an extension's stream already serves it. In the other order, the settings-only conversation's requests fail until the last conversation with a stream closes. Your app's own stream for that API then serves them, or else Pi's built-in one, with the settings merged so far. If neither implements the API, requests fail with "No API provider registered".

### If your app calls the runtime itself

- Pass the conversation's provider session ID as `sessionId`, so the request reaches its stream. Read it with `harness.snapshot(ProviderDoc, conversationId, context)`.
- `onPayload`, `onResponse` and `onProviderStreamEvent` reach a custom stream. A `fetch` function can't, and the request fails. The telemetry object stays in your app.
- Pass a signal, and abort it when the exchange and all its tool rounds are done. Outside a run, a stream's open query is held until then, or until the conversation closes or its worker exits. During a run it ends with the run, unless the run has answered and only its `afterRun` tasks are left.

Closing a conversation's extensions ends such queries and withdraws their providers before `session_shutdown` runs.

## Pi APIs

Pi's own loader and runner load extensions and call their handlers, so handler order, how results combine and how one failing handler is kept from the others are Pi's. What differs is below.

### Tools

- `registerTool` works, with `prepareArguments`, `executionMode`, `exposure`, `defaultActive`, `promptSnippet` and `promptGuidelines`. Cancelling a call cancels it in the extension too. Tools, like event handlers, can be registered after loading.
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
- `input` handlers are told `streamingBehavior` only while a run is under way.

### Requests and models

- `context`, `context_with_system` and `before_provider_request` can change a request's messages or payload.
- `ctx.model`, `setModel`, `getThinkingLevel`, `setThinkingLevel`, `model_select` and `thinking_level_select` work as in Pi. `setModel` switches only to a model with credentials.
- `ctx.modelRegistry` has `find`, `getAll`, `getAvailable`, `getProvider`, `hasConfiguredAuth`, `getApiKeyAndHeaders`, `getProviderAuth` and `getApiKeyForProvider`. `getProvider` gives the ID, name and base URL.
- `registerProvider(name, config)` and `unregisterProvider(name)` work as [Model providers](#model-providers) says.
- `ctx.getContextUsage()` measures the context as pi-durable does to decide when to compact. On a new conversation and right after a compaction, its tokens are unknown until the next request. After a change to the system prompt or tools, it reads low until then.

### Runs

pi-durable has no hook where a run starts, so `before_agent_start` and `agent_start` run once per run, at its first request.

**At the start:**

- `before_agent_start` gets the first input that started the run as the prompt, or as a custom message when an extension sent it with `triggerTurn`.
- They don't run again when the run goes on after an answer. A run your app continues after a failure, without new input, gets `agent_start` only, as in Pi.
- A follow-up placed after an answer starts a run of its own. In Pi it stays in the same one.
- `sections`, `appendSystemPrompt` and `promptGuidelines` are added to each of the run's requests, also after a restart. A section name Pi rejects is left out and reported to `onError`, where Pi fails the run.
- A returned `systemPrompt` is ignored, because pi-durable builds the prompt. In `before_agent_start` handlers, `event.systemPrompt` and `ctx.getSystemPrompt()` show the prompt Pi would build. Elsewhere `ctx.getSystemPrompt()` is empty.
- A returned message goes with the first request and is saved after its answer. A changed `selectedTools` applies from the next request.

**Turns:** `turn_start`, `message_end` and `turn_end` are for watching; what handlers return is ignored. `message_end` is for the model's messages only. Every response has a turn, a failed attempt's included. One that calls no tool ends its turn before it is saved, so its `turn_end` has no entry ID.

**At the end:**

- `agent_end` and `agent_settled` follow every run, including one that failed or was aborted before its first request and so had no `agent_start`. What handlers return is ignored.
- A failed or aborted run's messages end in one with its error or with `stopReason` `aborted`, as in Pi, unless it was aborted after its answer.
- A retry stays in the run, where Pi ends it and starts it again.
- A run continued after a failure gives the messages since the failed run's end. Extensions attached in between get the failed run's saved messages too.
- `agent_settled` follows each run, even when queued input starts the next one, and `ctx.isIdle()` is false in it then. Pi sends it once nothing more will run.
- The next request waits for these handlers, including one your app sends straight to an extension's provider. `conversation.waitForIdle` doesn't. A model, thinking level or tools set in them can miss the first request of a run that was already queued.
- If the process stops just as a run ends, its extensions get neither event.

### Compaction

**`session_before_compact`** can return `cancel` to decline, or a `compaction` whose `summary` replaces pi-durable's.

- `preparation` has the messages to summarize, the first kept entry's ID and the context's estimated size. The size is read just before the handlers run, so it can include an answer that arrived while an app's own hook waited. `willRetry` is true after a context overflow.
- `tokensBefore`, `details` and `usage` are saved as JSON and appear on the summary's `compaction` entry, also in a fork. A value JSON can't hold is left out and reported to `onError`. `firstKeptEntryId` is ignored: pi-durable keeps its own.
- Two summaries with the same text that keep the same entries share these fields, and the later ones win. That can also happen in a fork, or after a restart between saving the fields and placing the summary.

**`session_compact`** runs once a summary is placed, whoever asked for the compaction. `compactionEntry` is the entry `ctx.sessionManager` shows, `fromExtension` says whether a handler supplied the summary, and `willRetry` is true when pi-durable sends the request again after an overflow.

**`session_compact_failed`** runs once for each compaction that ends without a summary.

- `reason` is what started it, `willRetry` is false, and `fromExtension` says whether a handler had supplied the summary.
- `aborted` is true if it was aborted or a handler cancelled it. For a failure, `errorMessage` has Pi's words for the reason, then pi-durable's error.
- A manual compaction with nothing to compact has Pi's error for that. An automatic one has no event, as in Pi. One your app's own hook declined looks the same.
- A summary dropped because a later compaction or a reset came first has an error saying so.
- It also runs when a response overflows again after an overflow compaction, or is cut off below the model's output limit. It then has Pi's error for that, with `reason` `overflow`, and comes between `agent_end` and `agent_settled`. As in Pi, there is none for a response of another model than the conversation's, one older than the latest compaction, or while the conversation's own compaction setting is off. Unlike Pi, there is none with a virtual model. A cut-off answer's event can also be lost when your app's `onYield` moves the run to another generation.

The conversation's next request waits for the handlers of both events, including one your app sends straight to an extension's provider. Every summary is a `compaction` entry with the fields Pi stores, also one placed while no extensions were attached.

### Session and other APIs

- `session_start` runs on `attach`, with reason `resume` if the conversation has entries already. `session_shutdown` runs on `close`, which keeps what the handlers write and then releases what providers hold for the session, such as a connection.
- `exec` runs in the `env` you give `attach`, with Pi's `cwd` (by default `ctx.cwd`), `timeout`, `signal` and `maxBuffer`. Without an `env` it throws. An extension that reads files or starts programs itself doesn't go through `env`, so a sandboxed `env` doesn't contain it.
- `events` is shared by one conversation's extensions. `registerFlag` and `getFlag` work, with values from `attach`'s `flags`.

### What doesn't work

- **Accepted and unused:** commands, shortcuts, renderers and UI, as in Pi's print mode (`ctx.hasUI` is false). So are session names, labels, `ctx.shutdown()`, and handlers for other events, such as `session_tree` and `message_update`.
- **Refused:** `registerProvider(provider)` with a provider object, `registerVirtualModel`, provider OAuth, image generation, prompt classifiers, model discovery (`refreshModels`) and `getDefaultModelId`. At load they are reported in `extensions.errors` and the extension keeps the rest. Later they throw.
- **`appendUsage` throws,** so usage from another session isn't added to the conversation's totals.
- A tool's `directCallError` is never asked, and requests don't wait for a `registerPendingNamespace`'s tools.
- `billion-context` doesn't work when it patches `fetch`: a patch in a worker sees only that worker's requests, and built-in model APIs make theirs in your app. Its routing through `registerProvider` hasn't been tested.
- Any other Pi API does nothing or throws an error saying it isn't supported.

# Maintaining the adapter

For changing this package. [ADR 0038](../../../docs/adr/0038-pi-extensions-run-through-a-published-adapter-package.md) says why it is built this way.

## Update Pi

The adapter uses files of `pi-coding-agent` that Pi doesn't export, so it pins one exact version, and every Pi release needs a new release of the adapter. Dependabot opens the pull request. On its branch:

1. In `pnpm-workspace.yaml`, set `typebox` to the version the new `pi-coding-agent` pins. Dependabot leaves it alone, and `typebox.test.ts` fails if the two differ.
2. Read the release notes of `pi-coding-agent` and `pi-durable` for:
   - new extension events, methods and tool fields, to support or list as unsupported in the docs
   - new provider fields that hold functions: add those to `unsupportedProviderFields` in `src/protocol.ts`, as a function can't be sent from the worker
   - anything a workaround was waiting for, which the last paragraph of ADR 0038 lists
3. Run `vp check` and `vp test` here. They catch a moved file or a changed type.
4. Compare by hand what they can miss:
   - **Files read at run time.** A new dependency of `pi-coding-agent` that reads files beside its own code goes in `LEFT_INSTALLED` in `src/prepare-process.ts`.
   - **Work done at import.** The build drops it from Pi's modules, except those in `initializers` in the same file.
   - **Code repeated from Pi.** `promptSections` in `src/host-worker.ts` follows Pi's `core/system-prompt.js`. In `src/host.ts`, `SUMMARY_PREFIX` and `SUMMARY_SUFFIX` follow `core/messages.js`, and `DEFAULT_MAX_BUFFER` follows `core/exec.js`.
5. Load real extensions, as below.

## Load real extensions

The tests use small extensions of their own. This installs 13 published ones and opens each in a conversation:

```sh
vp run load-extensions
```

It takes about a minute and needs no API keys. To try others, name them:

```sh
node scripts/load-extensions.ts npm:pi-web-access@0.49.0
```

The extensions run with your permissions, so name only ones you trust.

Loading doesn't prove that an extension works. The list in `scripts/load-extensions.ts` says what each one exercises, so after a change to provider streams, for example, also try `pi-claude-bridge` by hand.

## Where each event comes from

Pi and pi-durable run an agent differently, so most Pi events are sent from a pi-durable hook. `#hooks` in `src/host.ts` installs them.

| Pi event                                       | Sent from                                                                    |
| ---------------------------------------------- | ---------------------------------------------------------------------------- |
| `session_start`                                | `attach`, and reopening after a worker exits                                 |
| `session_shutdown`                             | `close`                                                                      |
| `input`                                        | `extensions.input()` and an extension's `sendUserMessage`                    |
| `before_agent_start`, `agent_start`            | `beforeRequest`, at a run's first request, as no hook runs when a run starts |
| `turn_start`, `context`, `context_with_system` | `beforeRequest`                                                              |
| `before_provider_request`                      | `beforeProviderRequest`                                                      |
| `message_end`                                  | `afterResponse`                                                              |
| `turn_end`                                     | `afterTools`, or `afterResponse` when the model called no tool               |
| `agent_end`, `agent_settled`                   | `onRunEnd`, as `afterRun` misses runs that fail or are aborted               |
| `tool_call`, `tool_execution_start`            | `beforeTool`                                                                 |
| `tool_result`, `tool_execution_end`            | `afterTool`                                                                  |
| `tool_execution_update`                        | the worker, as a tool reports progress                                       |
| `session_before_compact`                       | `beforeCompact`                                                              |
| `session_compact`, `session_compact_failed`    | the Harness's commits, as no hook runs after a compaction                    |
| `model_select`, `thinking_level_select`        | the worker, when an extension changes them                                   |

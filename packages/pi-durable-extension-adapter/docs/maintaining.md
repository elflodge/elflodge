# Maintaining the adapter

For changing this package. [ADR 0038](../../../docs/adr/0038-pi-extensions-run-through-a-published-adapter-package.md) says why it is built this way.

## Update Pi

The adapter uses files of `pi-coding-agent` that Pi doesn't export, so it pins one exact version, and every Pi release needs a new release of the adapter. Dependabot opens the pull request. On its branch:

1. In `pnpm-workspace.yaml`, set `typebox` to the version the new `pi-coding-agent` pins. Dependabot leaves it alone, and `typebox.test.ts` fails if the two differ.
2. Read the release notes of `pi-coding-agent` and `pi-durable` for:
   - new extension events, methods and tool fields, to support or list as unsupported in the docs
   - new provider fields that hold functions: add those to `unsupportedProviderFields` in `src/protocol.ts`, as a function can't be sent from the worker
   - new members of pi-ai's `Provider`: serve them in `src/worker-providers.ts`, or add them to `hostProviderParts`, which keeps them only for a copy of a provider the app has
   - anything a workaround was waiting for, which the last paragraph of ADR 0038 lists
3. Run `vp check` and `vp test` here. They catch a moved file or a changed type.
4. Compare by hand what they can miss:
   - **Files read at run time.** A new dependency of `pi-coding-agent` that reads files beside its own code goes in `LEFT_INSTALLED` in `src/prepare-process.ts`.
   - **Work done at import.** The build drops a Pi module that is only imported for what it does at import, unless it is in `initializers` in the same file.
   - **Repeated code.** `promptSections` in `src/host-worker.ts` follows Pi's `core/system-prompt.js`. `beforeSettle` there follows `core/agent-session.js`. In `src/host.ts`, `DEFAULT_MAX_BUFFER` follows `core/exec.js`, and `SUMMARY_PREFIX` and `SUMMARY_SUFFIX` follow pi-durable's `harness/compaction.js`.
5. Load real extensions, as below.

## Load real extensions

The tests use small extensions of their own. This installs published ones and opens each in a conversation:

```sh
vp run load-extensions
```

It takes about a minute and needs no API keys. To try others, name them:

```sh
node scripts/load-extensions.ts npm:pi-web-access@0.49.0
```

Loading doesn't prove that an extension works. The list in `scripts/load-extensions.ts` says what each one exercises, so after a change to provider streams, for example, also try `pi-claude-bridge` by hand.

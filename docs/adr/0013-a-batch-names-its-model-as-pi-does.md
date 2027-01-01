# A Batch names its model as Pi does, and a Runner offers the models it can call

Every job of a Batch runs on one model at one thinking level, which the Batch's agent names or takes from the Organization's default as the Batch is created. A Runner has no model of its own: it reports the models it can call, each at the thinking levels it has, and the hub sends it only jobs on one of those at one of its levels.

## Who chooses

Whoever submits the work knows which model it needs, and whoever runs the machine decides which accounts and keys it may spend. So the choice is split there: callers pick the model, operators pick the providers.

- **A Runner offers every model of the providers it is signed in to with `login`, and of those `RUNNER_MODEL_PROVIDERS` names**, whose keys are in its environment. A key in the environment alone offers nothing, as it may be there for web search. Picking single models would be a second list to keep up with each provider's, and what a model costs is already bounded by each job's model budget and the spend limit (ADR 0054).
- **The Organization has one default model, and Runners have none.** Which model to use when nobody says is a choice about the work, so it has one answer, while what a machine can call differs per machine. With a default per Runner, the model a job ran on would depend on which Runner had room. Setting it asks no Runner either: what is offered changes with every login, and a new Batch is checked when it takes the default.
- **A Batch keeps the default it took.** Its jobs are comparable, and changing the default changes no work already submitted. The content a retry is matched by is what the caller sent, so a creation repeated after the default changed still finds its Batch.
- **The model belongs to the agent, not to a job**, as everything a Batch's jobs share does. Work that needs two models is two Batches.

## How a model is named

A model is a provider and a model ID, with a thinking level beside them, exactly as Pi names all three, and they reach Pi unchanged. The providers and models Pi supports then work without a mapping layer, and Pi's documentation applies as written. The thinking levels are Pi's own exported list, in the database an enum. Provider and model ID stay two fields everywhere: IDs contain slashes and colons themselves, such as OpenRouter's `openrouter/free`, so no separator joins them safely.

## Which level runs

A model has some of Pi's levels, not all. Given one it lacks, Pi runs another without saying so: most of its provider code takes the next level up, or else the next one down, and its code for Anthropic's models follows a rule of its own. On about a third of Pi's models, a job asked to run with thinking `off` would think, and cost more. So the hub sends no job at a level its model lacks, and the level a Batch shows is the one its jobs run at, unless an extension its Runner's operator installed changes it.

- **Runners report the levels**, as they make the calls: the hub may run another version of Pi. Where Runners differ on a model, each level that one of them has is offered, and a job goes only to a Runner that has its level.
- **A level the caller names is a requirement.** The hub refuses one the model lacks and lists those it has, before anything is spent.
- **A level nobody names is the hub's to pick**, as a caller should not need to know which models think: `medium`, as Pi's coding agent starts on, or on a model without it the next level up that it has, or else the next down. The Batch stores it, so it holds for all its jobs.
- **The default model may be set without a level**, as `stack start --model` does: each Batch then gets the level the hub picks. One set with a level is held to it like a caller's.

## What is refused and what waits

The hub refuses a new Batch whose model no registered Runner offers, or not at its level, as it is most likely mistyped, and one without a model while there is no default. One that only disconnected Runners offer is accepted: they are expected back. Its jobs wait as `modelUnavailable` and hold back none behind them, as with the spend limit. A job that has started waits for its own Runner, which alone has its journal.

A Runner sent a model or level it no longer offers, as after a `logout`, fails the job as `modelFailed` rather than run it on another: a caller who named a model would otherwise get results of a different one without knowing.

`RUNNER_MODEL_BASE_URL` serves the one provider the Runner's settings name, with that provider's API key. A Runner naming several does not start with it, as a URL speaks one provider's API, nor does one naming a provider that takes only a sign-in, whose models would stay at the provider's own URL.

## Signing in

A Runner authenticates through Pi with a provider API key or an account sign-in. Its `login` command offers the provider's supported methods and saves the chosen credential in its data directory; typed keys are hidden, and `--with-api-key` reads one from stdin for scripted setup. Stored credentials take precedence over ordinary environment keys. `logout` removes one provider's stored credential without removing others or changing the environment. Pi refreshes subscription sign-ins, such as Sign in with ChatGPT; a failed refresh requires repair rather than silently switching to an environment key. A host without a browser signs in by opening the sign-in page on any device and pasting back the address the page ends on.

A running Runner reads its saved credentials again before each sync, so a login or logout changes what it offers without a restart. Reading them takes under a millisecond, while a file watch would miss changes on some of the mounts a data directory can be on. A job already running on a provider that is logged out of goes on with a key for it from the Runner's environment, if there is one, even one the operator never named: Pi looks there whenever nothing is stored, and its runtime takes no other source. A Runner that can offer nothing starts all the same, with a warning: a login is then all it needs, and jobs it already holds can still be paused, cancelled and deleted.

A sign-in belongs to one person: the Runner runs that person's own jobs on it, on a host only that person controls. OpenAI's Sign in with ChatGPT Terms allow requests from "expressly authorized automations or background processes" with "express consent before background use", from "a remote runtime only that user controls", with tokens stored "local and under the user's control", and forbid "using one user's subscription to fulfill another user's requests". `login` states before the sign-in that the Runner will use it in the background. A Runner that runs other people's jobs uses a key. `login` signs in to any provider as Pi offers its sign-in, except Google AI Ultra: Pi signs in to it with an OAuth client Google approved for Pi only and other apps must register their own, so the Runner refuses that provider until it has one. Whether a provider's terms allow unattended use is for its operator to check.

## Considered options

- **A model per Runner**, the earlier choice: a second model needed a second Runner, each with its own slots, and jobs could not say which of the two they needed.
- **A single `"provider/model"` string**, or a thinking level of our own: a mapping kept in step with Pi, which buys nothing while Pi is the only harness. A common format can be designed when a second one exists.
- **Accepting any model and letting its jobs wait**: a mistyped ID would show only as jobs that never start.
- **Running the nearest level when the named one is missing**, and storing it: one submission would then run across many models, but one that asked for `off` could run and cost as `high`. If callers need it, it can be a choice they make, settled by the hub as the Batch is created.
- **Offering only the levels all Runners share**: it would hide a level that a Runner has and jobs can run at.
- **API keys only**, the choice before subscription sign-ins: it held while they needed a browser on the host and their terms covered only interactive use.

## When to reconsider

- When Pi's runtime lets its caller say which environment keys count: a logout can then end a running job's access too.
- When callers need several credentials of one provider: Pi keeps one per provider, so choosing among them needs names on the Runner.
- When a provider's terms exclude unattended use of its sign-in, or when Runners shared by several people need a subscription of their own.

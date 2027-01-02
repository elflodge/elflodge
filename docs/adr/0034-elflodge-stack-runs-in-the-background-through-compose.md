# `elflodge stack` runs in the background through Docker Compose

`elflodge stack` runs a hub, a Runner and the hub's Postgres on this machine from the images released with the same version of the CLI (ADR 0032). It serves both first tries and daily use: users can be done with their terminal before their jobs finish. At startup it prints the local dashboard URL, the owner's email and how to retrieve the initial password. The other namespaces, such as `jobs` and `batches`, act on the selected hub; `stack` always manages this machine's deployment.

The command writes a Compose file following the repository's `compose.yaml`, with its saved settings in place of `.env`, its own project name, `elflodge-stack`, and the hub published on `127.0.0.1` only. All three containers use `restart: unless-stopped`, so Docker brings them back after a restart unless the user stopped them. `start` runs `docker compose up -d --wait`, first for the hub so it can create the initial keys, then for the Runner. Unless the Runner is already running unchanged, it first starts a job's sandbox in a temporary Runner container, which also finds whether this machine needs the Runner's AppArmor profile (ADR 0027). Before creating or replacing a Runner, it checks in another what the new one would offer. It returns with the hub healthy and the Runner initialized and synced with it, and prints the hub URL. Repeating it leaves an unchanged, healthy stack running. A proper-lockfile lock covers each mutating command (`start`, `stop`, `delete`, `login`, `logout`), never the lifetime of the deployment.

| Command                  | Effect                                                                                                                                 |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| `stack start`            | Starts in the background and waits for the hub and Runner startup; keeps existing data.                                                |
| `stack stop`             | Runs `compose stop`; keeps containers, volumes and credentials.                                                                        |
| `stack delete`           | Runs `compose down --remove-orphans --volumes`; removes the database and Runner data and the saved credentials file, without a prompt. |
| `stack status`           | Shows Compose's container state, health and image versions, the saved hub URL and available authentication-source information.         |
| `stack logs`             | Prints Compose's logs; `--follow` keeps following them.                                                                                |
| `stack login`            | Saves a provider API key or account sign-in in the Runner's volume.                                                                    |
| `stack logout`           | Removes the selected provider's saved credential.                                                                                      |
| `stack initial-password` | Prints the initial password for the dashboard owner.                                                                                   |
| `stack env`              | Prints the saved hub URL and jobs API key as shell exports.                                                                            |

What a start creates is kept for the next: the database and the Runner's data, which holds its registration and provider credentials, in the project's volumes; the secrets the database and hub were created with, the owner's password and the keys made on the hub, in one file readable only by the user, in their data folder, never the working directory. The Postgres password is fixed when its volume is created, so `delete` removes that file only once the volumes are gone. On its first start the command signs in as the owner the hub created and creates a registration key for Runners and a key for job commands, Secrets and the Runner listing. The stack reads its Runner's capabilities with that second key even after the owner changes their password. On upgrade the jobs key may already be in other clients' hands and its grants are fixed, so the stack keeps it and creates a separate key for the listing when the initial password still works. Other `elflodge` commands use the saved hub and key as a pair when neither `ELFLODGE_URL` nor `ELFLODGE_API_KEY` is set, so a key is never sent to a hub it was not made for.

`delete` names the destructive operation directly. `reset` left unclear whether the command starts again afterwards, while a deletion flag on `stop` would make a normally non-destructive operation capable of erasing data. Neither command prompts. `status` and `logs` replace watching a foreground terminal; `stop` and `delete` make cleanup explicit. To upgrade, stop the stack, back up its stopped volumes, then start with the new CLI version.

## Provider credentials and container lifetime

`--provider` and `--model`, given together, set the Organization's default model, and credentials are managed apart from it. A user can add credentials for another provider without changing the default or restarting a deployment, and the running Runner then offers that provider's models (ADR 0013). `login` and `logout` therefore operate independently, through Pi's provider methods and the existing credential store in the Runner volume. A temporary `compose run --rm --no-deps` container uses an isolated declaration of that volume; it needs no running hub and cannot overwrite the running deployment's Compose configuration. Login offers only the authentication methods the provider supports and masks typed keys. `--with-api-key` reads one key from stdin for scripted persistence; methods requiring additional inputs direct callers to interactive login.

The default is the hub's, where owners and admins can change it, so a start without the two flags sets one only while there is none: setting it on every start would undo what an owner chose there. It is no setting of the Runner's, so changing it never replaces one. Setting it is a member's right that no API key has, so `start` signs in as the owner with the initial password. Once that is changed, it leaves the default to the owner.

A forwarded key serves the providers that `RUNNER_MODEL_PROVIDERS` names, forwarded with it. They are named, not derived from the models starts are given: whoever runs the machine picks the providers, others pick the default model, and a derived list made every new default decide whose keys and URL still counted. A flag of its own, saved as `--search` is, would spare nothing, as `--env` replaces the list and so asks for the key again anyway.

Before a Runner is created or replaced, the Runner's `auth-check` runs in a temporary container with the proposed environment, while nothing has been stopped. It refuses:

- settings no Runner starts with;
- a default this start is given, or a new stack's first, that the Runner would not offer;
- losing a provider that the running Runner offers, as its running jobs would fail. The hub says what it offers now, so a start is refused too while the hub does not answer. `stack stop` first, which leaves nothing running to compare, is how to retire a provider or go ahead without the hub.

One command decides all three against the proposed settings, by the rule the Runner offers models by, and the stack reads only its exit code. The stack could compare what the command prints instead, but an interactive check holds the terminal for its login prompt, so its output cannot be captured as well. An interactive check offers the same login operation when authentication is missing; a noninteractive one gives instructions. A stored sign-in whose refresh fails is a repair case, not permission to silently use a different credential. The check resolves Pi's configured credentials; it does not prove that an API key will be accepted by the provider.

A Runner that stays is not checked: its environment is as it was, and the default is the Organization's choice whether or not a Runner offers it (ADR 0013). The start says when none does.

`start --env NAME` explicitly forwards same-name variables only to the Runner. Pi interprets them and retains its stored-credential precedence. The stack saves the names, but never their values. Docker retains environment values in an existing container: unchanged running or stopped Runners can be reused without the original shell. Recreating a Runner requires its forwarded variables again and validates them before changing the hub. A hub-port change alone preserves the Runner. Compose waits for the Runner image's healthcheck, which passes once the Runner has finished starting, rather than trying to execute another authentication command in a process that may be exiting. Omitting `--env` retains the names; providing a list replaces them and refreshes the values; `--clear-env` removes them.

The Runner image declares the healthcheck, as the hub's image declares its own, so any Compose deployment can wait on the same signal with `up --wait`; its default command enables a process-owned TCP listener on the container's loopback address only after sandbox preparation, identity loading or registration, and a successful first hub sync. The existing Effect socket server manages its lifetime, including closing probe connections. A restarted process cannot inherit a ready listener. Docker probes every second during startup and every 30 seconds afterwards; each probe starts Node, but does not resolve credentials or call a provider. This is a startup signal, not a promise of ongoing connectivity or valid provider keys. A persistent marker file could survive a crash; an independent authentication probe would not establish that the main process initialized. A Runner started on a host without the flag opens no listener, so several can share one host.

Compose bounds each health wait to 60 seconds. Credential preflight also bounds its caller's wait to 60 seconds, separately from interactive prompts; Pi keeps its own OAuth refresh and persistence semantics. If a newly launched or restarted Runner fails to become ready, or its readiness wait is interrupted, the CLI stops that Runner to end its restart loop, keeping its container, retained environment, the hub and all data. Cleanup finishes before releasing the mutation lock. It reports the remaining state and directs the user to the logs. A failed readiness check of an already-running Runner leaves it running. Failed preflight changes nothing in the deployment.

These lifetimes rule out both silently importing ambient keys and keeping another host-side copy for recreation. They also rule out always asking for variables on unchanged starts. Compose's configuration hash includes resolved environment values, so it cannot determine whether to preserve the Runner without retrieving or resupplying those secrets. A label instead records the nonsecret Runner declaration; an unchanged declaration can reuse its container with `--no-recreate`. The initial registration key is excluded because an already registered Runner uses its persisted identity. Containers without the label are recreated after preflight.

`status` reports authentication source without showing credentials. A running Runner can resolve its actual environment and store; a stopped container cannot be checked against the invoking shell as though it were its runtime environment. Logout removes stored authentication only: an explicitly forwarded environment credential can still apply.

## Precedents

Argo CD also prints the initial administrator password on request. [`argocd admin initial-password`](https://argo-cd.readthedocs.io/en/stable/user-guide/commands/argocd_admin_initial-password/).

Verified against documentation or source on 2026-10-28:

- [Supabase's `start`, `stop` and `status`](https://supabase.com/docs/reference/cli/start) manage a background local stack; its [container specifications use `unless-stopped`](https://github.com/supabase/cli/blob/develop/apps/cli/src/command-internal/db-bootstrap/docker-create-args.ts).
- [MongoDB's `atlas local start`, `stop` and `delete`](https://www.mongodb.com/docs/atlas/cli/current/command/atlas-local/) distinguish starting, pausing and deleting a deployment.
- [Redpanda's `rpk container`](https://docs.redpanda.com/streaming/current/reference/rpk/rpk-container/rpk-container/) provides `start`, `stop`, `status` and `purge`; its [command description](https://github.com/redpanda-data/redpanda/blob/dev/src/go/rpk/pkg/cli/container/container.go) is “Manage a local container cluster”.
- [minikube's commands](https://minikube.sigs.k8s.io/docs/commands/) distinguish `start`, `stop` (keeping data) and `delete` (removing the cluster).
- [Colima's `start`](https://colima.run/docs/commands/#colima-start) runs in the background by default, with `--foreground` optional.

## Considered options

- Reading Runner capabilities with `docker compose exec psql` would couple the CLI to the hub's private database schema. The CLI reads hub data through its HTTP API.
- Keeping the Runner listing member-only would require signing in at every start. Once the owner changes the initial password, the stack could no longer read the listing.
- A foreground server that removes its containers when the terminal closes: this tied job availability to a terminal's lifetime. The earlier objection that detached containers keep running after the user is done is reversed: daily users are done with their terminal before their jobs. Explicit lifecycle commands cover cleanup.
- Bundling the hub and the Runner into the CLI and running them as processes on the host, with only Postgres in a container: the hub needs Node 26 while the CLI supports Node 22 (ADR 0024), and a Runner on the host needs bubblewrap, socat and ripgrep installed on Linux, which the image carries.
- The Docker API through a library, such as dockerode or Testcontainers: Compose already declares the services, their order, health checks and volumes, and either library would add a Docker client to a bundle every user of the CLI downloads.
- A fresh database on every start: the Runner would register again each time, and a subscription sign-in, which needs a person at a browser, would be lost with its volume.
- Running jobs without a sandbox where the host refuses one: unsandboxed jobs see the Runner's environment, holding the provider's key, and its data, holding any sign-in. `stack start` instead stops before any sign-in and prints what the host needs, on Ubuntu the Runner's AppArmor profile (ADR 0027).

## When to reconsider

When the CLI bundles the hub and the Runner or when Compose can compare a declaration independently of resolved secret values.

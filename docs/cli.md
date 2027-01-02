# The Elflodge command

`elflodge` calls a hub's API with an API key: one command for each call a key can make, with the API's names, flags and help. It needs Node 22.19 or later, and runs with `npx elflodge`. `elflodge --help` lists every command, and `elflodge <command> --help` its flags.

Calls only a signed-in member can make, such as creating API keys, are not commands.

## Which hub it calls

- `ELFLODGE_URL`: the hub's URL.
- `ELFLODGE_API_KEY`: an API key holding the permissions the calls need, such as `job: ["create", "read"]`.

Without either, the commands call the hub `elflodge stack` runs with the key it made, and say so on stderr.

## Input and output

Each command takes its input as one flag per field, or whole as JSON: from a file with `--input <file>`, from stdin with `--input -`, or inline with `--json`. `jobs submit` takes JSON only, since a job's `input` field would otherwise take the `--input` flag. A command prints the API's answer as one line of JSON. An error the hub answers prints its Problem Details on stderr and exits with 1. The `blobs` calls, which check and upload file content, have no commands: `batches submit --each` hashes local files and uploads the ones the hub lacks.

When the hub locates an issue, its Problem Details includes one entry for every issue found at that check. For example, a custom ID already used for different job content produces this response:

```json
{
  "type": "about:blank",
  "status": 422,
  "title": "Unprocessable Content",
  "detail": "✖ Already used in the Batch for a job with other content\n  → at jobs[0].customId",
  "errors": [
    {
      "detail": "Already used in the Batch for a job with other content",
      "pointer": "/jobs/0/customId"
    }
  ]
}
```

The pointer counts from zero within that request. If this is the first job in the second group of 1,000, `batches submit` also prints `job 1001: /customId: Already used in the Batch for a job with other content` when stderr is a terminal. A pipe receives the Problem Details document and, if the CLI generated the Batch ID, the recovery hint with the ID to pass to `--id`. Query and path issues use a `parameter` name and header issues use a `header` name.

## Jobs and Batches

```sh
elflodge jobs limits
elflodge jobs submit --input job.json
elflodge jobs wait --id <job ID>
elflodge jobs download --id <job ID> --output-dir ./files
elflodge jobs inputs --id <job ID>
elflodge batches agent --id <Batch ID>
elflodge batches submit --each invoices/*.pdf --instructions "Extract the total." --output-schema schema.json --wait --output-dir ./results
elflodge jobs --help
```

- `jobs limits` reads the hub's default timeout and total model budget for each job in a new Batch and the maximum a caller may supply for each. It requires a key with `job:read`.
- `jobs submit` submits one job as a Batch of one, without a failure breaker: it creates the Batch and its job in one call, and prints the job's IDs, `{ id, customId }`; `jobs get --id` reads how the job stands. It retries a call that got no answer or a server error, at most twice, under one ID, the job's custom ID and its Batch's ID: yours, as `customId` in the job's JSON, in a Batch ID's syntax (1 to 100 letters, digits, `_` and `-`, not beginning with `-`), or a UUID it makes for this run. A made ID is printed on stderr only if the command fails or is stopped with Ctrl-C, which exits with 130. Submitting again with that ID tells whether the job was accepted; give a job an ID of your own to make submitting it safe to repeat, also after the command was killed outright. If an exact repeat finds the Batch cancelled, it prints the job's IDs, reports the cancellation and exits with 1.
- `batches create` accepts an optional `jobs` array of 1 to 1,000 jobs. The Batch and jobs are created together. It prints the Batch with a `jobs` member among the Batch's own: in request order, each `{ created, job }`, the job's IDs as `{ id, customId }` and whether it was created, or an empty array when none were given. The command retries the same way, under the Batch's `--id` or one it makes and prints only if it stops early.
- `batches add-jobs` adds 1 to 1,000 jobs to a Batch and prints `{ batch, jobs }`, so the Batch's ID is `.batch.id`: `jobs` in the order given, each `{ created, job }`, the job's IDs as `{ id, customId }` and whether this add created it.
- `batches submit` runs a whole Batch, its agent from `--instructions` and `--output-schema`, a file holding the JSON Schema each output must match. `--provider` and `--model` together name the model its jobs run on, and `--thinking` how hard it thinks ([Models](#models)). Its jobs come from a JSONL file, one job's JSON per line as `batches add-jobs` takes it, or from `--each` with files and folders; the two cannot be mixed. Blank lines, also those holding only whitespace, are skipped; any other line that is not a job's JSON is refused, named by its place among the jobs.
  - With `--each`, a file becomes a job with that file as its one Input file, and a folder a job with every file in its tree at its path in the folder. Hidden files and folders are left out, given or inside a folder, and a link to a folder inside a folder, or a folder it cannot read, is refused. A job's custom ID is its path as given, normalized, so `./invoices/a.pdf` is the job `invoices/a.pdf`. The command hashes each file, asks the hub which it already holds, and uploads the rest, five at a time, each retried as a call is.
  - It packs jobs in order, up to 1,000 jobs and 16 MiB per request, including the agent in the first request, so a Batch within both limits goes in one request. If the agent and first job exceed that limit together, the command refuses before sending anything. Each group commits together, so a refused create leaves no new Batch and a later refusal preserves what was accepted. It retries as `batches create` does under `--id` or one it makes, which it prints only in the hint for running it again if it stops early, and without `--wait` in the hint for following the Batch, which needs it; running the same command again with that ID adds only the jobs the Batch lacks. It prints the Batch. An exact repeat on a cancelled Batch reports the cancellation and exits with 1, including while the hub awaits a Runner’s acknowledgement of the cancel.
  - With `--wait`, it waits for a pending cancellation to finish and until no job is queued, running or paused, then prints the Batch, as `batches get` does; when stdout is a terminal, it prints in its place one line for a person: the tokens and cost the Batch used, with its ID when it made the ID. With `--output-dir`, it first saves one JSON line per job there, in order: `{"customId", "id", "status", "output"}` in `output.jsonl` for each job that succeeded, and in `error.jsonl` for the rest, `"failure"` in place of `"output"` for a failed job and neither for one cancelled or not ended. It then saves the files the agents left in `artifacts/<job ID>/`, at the paths the line lists as `artifacts`. Once the hub has pruned a job, they are gone: such a job's line has `"prunedAt"`, and the command says on stderr how many there are. A file that would hold no line is not saved, and when stderr is a terminal, it names each file saved. The folder is made if absent, in a parent that must exist, as are the files, readable by their owner alone; a folder already holding either file or `artifacts`, even as a link, is refused before anything is sent, as is `--output-dir` or `--wait-timeout` without `--wait`. Saving counts toward `--wait-timeout`, and when it fails the Batch is still printed and the command exits with 1. A timeout or Ctrl-C during saving leaves the files it had begun, which a rerun into the same folder then refuses. A known cancellation is reported even if saving fails or the wait times out. It exits with 0 when every job succeeded and the Batch was not cancelled; 1 when one did not, when the Batch was cancelled, or when its failure breaker paused it, which ends the wait and says how to resume; and 124 when `--wait-timeout` passes, a duration such as `30m`, `90m` or `1.5h`; `0` waits without limit, as does leaving it out, and a number without a unit is refused. Ctrl-C stops waiting, exits with 130 and leaves the Batch running.
  - Progress, of uploads and of the wait, ending with `Completed: N succeeded, N failed.` once no job is unfinished, the Batch's ID when the wait starts if `--id` gave it, and the hint after a submit without `--wait` go to stderr only when stderr is a terminal, as git shows its progress, so stdout can go to a pipe or a file while a person watches.
  - When some of the Batch's jobs show their status unknown, as when their Runner has not been heard from for two minutes, it says so on stderr, and again once every status is known, whether or not stderr is a terminal: it is a warning, not progress. It keeps waiting, as those jobs may still be running.
- `jobs wait` reads the job until it ends, every 10 seconds; a read that got no answer or a server error is retried as a submission is, and an error that remains ends the wait. It prints the job and exits with 1 unless it succeeded. A paused job keeps it waiting, as its work is still owed, until the job is resumed and ends or is cancelled. When the job's status turns unknown, it says why on stderr, and again once the status is known, and keeps waiting. Stopping it leaves the job running.
- `jobs download` saves the files a succeeded job's agent left for you, its artifacts, in `--output-dir`, the current folder by default, and prints the list of them. Each is checked against its digest. A file that already exists is not overwritten, and the command exits with 1. With `--input-files`, it saves the job's Input files instead, whatever the job's status.
- `jobs inputs` prints what a job was given: its input text and the list of its Input files. `batches agent` prints a Batch's instructions, model, Output contract and limits; the tools are set on the Runner. Both help judge an output against its source; a job shows as `pruneAfter` when the hub will delete its inputs.

## Models

```sh
elflodge models list
elflodge batches submit jobs.jsonl --output-schema schema.json --provider openrouter --model openrouter/free --thinking low
```

All jobs of a Batch run on one model, which the Batch names as Pi does, by provider and model ID. In JSON, that is the agent's `"model": {"provider": "openrouter", "modelId": "openrouter/free"}` and `"thinkingLevel": "low"`, for `jobs submit` too. A Batch that names no model takes the default model of that moment and keeps it. A level given alone applies to the default model. With none given, the Batch takes the level set with the default model, if it takes that model and a level was set with it, and otherwise `medium`, or on a model without it the next level up, or else down.

`models list` prints `{ models, defaultModel }`: the models your Runners offer, each with whether a Runner offering it is `connected`, whether its jobs can search the web (`webSearch`), the `thinkingLevels` it has and the one it gets when you name none (`defaultThinkingLevel`), and the default, or null. The hub refuses a Batch on a model no Runner offers, or at a level the model lacks. When only disconnected Runners offer it, its jobs stay `queued` with `blockedBy: "modelUnavailable"` until one connects. The API key needs `job:read`.

## Secrets

A Secret is a credential jobs can use without holding it, such as a GitHub token. Say which hosts it may be sent to, and name those a Batch's jobs need:

```sh
printf %s "$MY_TOKEN" | elflodge secrets set --name GITHUB_TOKEN --hosts github.com api.github.com
printf %s "$MY_KEY" | elflodge secrets set --name LINEAR_KEY --hosts api.linear.app
elflodge batches submit jobs.jsonl --output-schema schema.json --secrets GITHUB_TOKEN LINEAR_KEY
```

Each job finds a placeholder in the environment variable `GITHUB_TOKEN` and uses it as it would the token, as in `curl -H "Authorization: Bearer $GITHUB_TOKEN" https://api.github.com/user`. The Runner puts the real value in on the way out, only over HTTPS, only to those hosts, on any port, and only in the `authorization` header, or the one `--header` names, such as `x-api-key`. For a name and password, store the password alone and use it as in `curl -u "name:$PASSWORD"`.

With several credentials for one tool, say which one takes the variable the tool reads: `--secrets GITHUB_TOKEN=GITHUB_TOKEN_STAGING` puts the Secret `GITHUB_TOKEN_STAGING` in `GITHUB_TOKEN`. In JSON, for `jobs submit` too, the agent's `secrets` always gives both, variable first: `{"GITHUB_TOKEN": "GITHUB_TOKEN_STAGING", "LINEAR_KEY": "LINEAR_KEY"}`.

`secrets set` with a name already there replaces its value and hosts, and its header if you give one; running jobs get the new value within about a minute. `secrets list` shows names, hosts and headers, never values. `secrets delete --name GITHUB_TOKEN` deletes one: queued jobs that name it wait, with `blockedBy: "secretMissing"` unless something else blocks them first. A key needs `secret: ["use"]` to list Secrets and submit jobs that name them, and `secret: ["set"]` to change them.

Secrets serve whatever signs in with an HTTPS header: APIs, git over HTTPS and package registries. They do not reach databases, SSH, WebSocket or AWS's signed requests. [What a Runner needs](../apps/runner/README.md#secrets) to run jobs with Secrets.

## Runners

`elflodge runners list` lists the Runners, when the hub last heard from each, the models each offers and their reported capabilities, including web search. The API key needs `runner:read`.

## A hub and a Runner on this machine

`elflodge stack start` runs a hub, a Runner and Postgres with Docker, from the images released with this version of the command. It returns once the hub is healthy and the Runner has started, and leaves the stack running in the background. The containers restart with Docker unless explicitly stopped. `--provider` and `--model` together set the default model, using Pi's exact names. Without them, a start leaves the default as it is, or sets `openrouter/free` from `openrouter` while there is none. `--port` sets the local hub port, initially 8787.

```sh
elflodge stack start
elflodge stack start --provider openrouter --model openrouter/free
```

The `stack` commands manage this machine regardless of the hub selected for `jobs` and `batches`.

### Credentials

`stack login --provider NAME` signs in to a provider, or saves its API key, in the Runner's volume. It works before the first start, and a running Runner then offers that provider's models beside the others, so it is also how to add a second provider. Pi supplies the methods: provider API keys, account sign-in, or a choice between them. Typed keys are hidden. An interactive first start offers the same login. In a script, pipe the key:

```sh
printf %s "$MY_KEY" | elflodge stack login --provider openrouter --with-api-key
```

Providers needing additional inputs require interactive login. `stack logout --provider NAME` removes only that provider's saved credential.

Forward variables instead when keys are injected for each run, when a provider's credentials are several variables, or to call its models at a URL of your own with `RUNNER_MODEL_BASE_URL`. Repeat `--env NAME` for each, under Pi's names, and name the providers to offer in `RUNNER_MODEL_PROVIDERS`, separated by commas:

```sh
RUNNER_MODEL_PROVIDERS=openrouter OPENROUTER_API_KEY="$MY_KEY" elflodge stack start --env RUNNER_MODEL_PROVIDERS --env OPENROUTER_API_KEY
```

Only the Runner gets them. The stack imports no provider keys merely because they exist in your shell. It saves forwarded names, never their values. Docker retains the values in the existing container, so an unchanged start or a restart after `stack stop` needs no original variables. Recreating the Runner requires them again. Omitting `--env` retains the names; an explicit list replaces them and refreshes their values; `--clear-env` removes them. Saved provider login takes precedence over ordinary environment credentials, as in Pi. A failed sign-in refresh requires repair rather than silently switching to an environment key.

Before a start creates or replaces the Runner, it checks that the new one would offer the model you give, or a new stack's `openrouter/free`, and every provider the running one offers. If not, it changes nothing and says what to add. To retire a provider, run `stack stop` first.

### Operating the stack

`stack initial-password` prints the saved initial password for `owner@example.com` on the local dashboard at `http://localhost:8787/dashboard/` (or the port set with `--port`). After changing it in the dashboard, sign in with your chosen password.

`stack stop` keeps the containers, database, files, Runner data and credentials. `stack delete` removes the database, file and Runner volumes, including saved logins, and the stack's saved configuration, without a prompt. `stack status` shows the hub URL, container state and health, image versions, and authentication source where available. `stack logs` prints logs; `--follow` keeps following them.

`stack env` prints the hub's address and jobs API key as shell exports. `ELFLODGE_VERSION` selects another image version. For the backup and upgrade procedure, see [the local stack deployment guide](deploy.md#one-machine-the-local-stack).

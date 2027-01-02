---
name: elflodge-agent-batches
description: Automate repeated tasks with parallel agents through Elflodge (formerly agent-batch). Use for batch document extraction, classification, enrichment, structured outputs, and submitting or recovering Elflodge jobs.
---

# Elflodge Agent Batches

[Website](https://elflodge.com) · [GitHub](https://github.com/elflodge/elflodge)

Turn a repeated task into independent agent jobs with structured results. Each job has files and shell tools in an isolated workspace. Keep deterministic work in ordinary code; use agents for the parts that need judgment.

Start with the case at hand:

- **New work**: follow the steps below in order.
- **A Batch that already exists**, such as one whose wait ended, that failed or paused, or whose results are still to be fetched: read [Recover a Batch](references/recover.md) and work from its ID. Its jobs are already submitted.

## 1. Prepare the unit of work

Identify one unit of work, the files it needs, and what a correct answer looks like.

Put the task and its edge cases in the instructions; field names in the schema carry too little. Choose an output schema that represents uncertainty: for extraction, allow `null` for missing facts and include a reason when useful. If a job should also return files, such as a report or an image, have the instructions tell the agent to put them in its `artifacts` folder.

Note whether the job needs to read images or rendered PDF pages, fetch web pages, or search the web. If it must sign in to a service, never put the credential in its input or instructions: have an owner or admin store it as a [Secret](https://github.com/elflodge/elflodge/blob/main/docs/cli.md#secrets), and name it with `--secrets`. Step 2 checks the setup against those needs.

For PDFs, check the tooling as [the invoice example](references/invoice-extraction.md#check-pdf-tooling) describes. The rest of that page is a sample batch to run when the user has no documents of their own yet.

Done when you can state the unit, its input files, the schema, any files to return, and the needs noted above.

## 2. Connect and check the setup

Use an existing hub when `ELFLODGE_URL` and `ELFLODGE_API_KEY` are set, and keep credentials out of output. Otherwise, with Docker and Node 22.19 or later, check `npx elflodge stack status`, then run `npx elflodge stack start` if needed. First start offers provider sign-in; even the default free OpenRouter models need authentication. The owner completes interactive authentication.

The installed setup is the authority. A deployment may still run an older release such as 0.9, so where its `npx elflodge --help` or its reported behavior differs from this skill or from the [CLI reference](https://github.com/elflodge/elflodge/blob/main/docs/cli.md) on `main`, follow the installed setup. Read the [release scope](https://github.com/elflodge/elflodge/blob/main/docs/release-scope.md) before suggesting capabilities beyond this workflow.

If step 1 noted a need for images, web pages or search, confirm this setup provides it, using [What jobs can reach](#what-jobs-can-reach). Sources, in order:

1. What `stack start` reports for the local stack.
2. `runners list`, which prints the capabilities each Runner reported. Its API key needs `runner:read`, which the local stack's has.
3. The Runner's operator, for what those leave open.

Jobs go to any Runner with a free slot that offers their model, whatever its web setup, so a need must hold for every Runner the hub may use.

Choose the model: `npx elflodge models list` prints the ones the setup offers and its default. Use the default unless the user asks for another or the work needs one, such as a model that accepts images; then name it with `--provider` and `--model`, both given, and say so, as models differ in cost. Without a default, ask the user which to use.

Work with the models, search and network the setup already has. When a need is unmet, tell the user which one and what the operator would change; a provider key that happens to be available is not a decision to use it.

Continue when the hub answers and each requirement needed for the work is supported. If a requirement is unmet, resolve the setup or adapt the task before submitting dependent jobs.

## 3. Pilot

Run a small pilot as its own Batch: ordinary and difficult cases with known expected answers. When the user already has a tested agent, reuse that work as the evidence. The Canary, the first five jobs that a Batch by default runs ahead of the rest, does not replace a pilot: it catches jobs that fail to run, says nothing about whether answers are right, and when it succeeds the rest start by themselves.

```sh
npx elflodge batches submit --id invoices-pilot-1 --each pilot/*.pdf \
  --instructions "$(cat instructions.txt)" --output-schema schema.json \
  --wait --output-dir ./pilot-results-1
```

Each file after `--each` becomes one job, except hidden ones, which are left out. Each directory becomes one job holding that directory's files, so a parent directory yields one job, not one per file; use a directory per job for related files that must be reasoned over together.

The output directory holds one JSON line per job: successes in `output.jsonl` as `{customId, id, status, output}`, and the other outcomes in `error.jsonl`, with failure reasons where available. A file that would be empty is absent. Files the agents returned are in `artifacts/<id>/`, listed as `artifacts` on the job's line. If the wait ends with an exit code other than `0`, read [Recover a Batch](references/recover.md).

Schema validation checks an output's structure, not its truth or completeness. Read every output beside its source and expected answer, check that no file it should return is missing, open those files, and sort what is off:

- **Plainly wrong**: it contradicts the source or the instructions. Revise the instructions or the schema yourself.
- **The user's call**: the source allows more than one answer, and the right one depends on what they want, such as which of two dates counts. Bring them only these cases, each as a question with your recommendation and a link to the job, `<hub URL>/dashboard/jobs/<id>`, with the `id` from its result line. After sign-in, that page shows the output beside the job's input, files and instructions. Write their answer into the instructions, so it holds for every job.

After any revision, run a new pilot Batch and read its outputs the same way.

Done when the outputs meet the task's acceptance criteria, or the user has accepted the limitations you reported.

## 4. Run the batch

Settle these three, then submit the full list with the pilot's command, instructions, schema and model, under a new Batch ID and into a new output directory.

**Jobs.** A glob such as `invoices/*.pdf` is not recursive. Expand the paths and confirm the job count before submitting, keep sidecar files out of the list, and keep a mapping from sources to any preprocessed inputs. For deep or very large collections, inventory the files first and use the CLI reference's JSONL submission; a shell argument list has a size limit.

**Batch ID.** Choose a stable one, and save the command with its files. The same command with the same ID adds only the jobs the Batch lacks and leaves the others as they are. A Batch's instructions, schema and model cannot change; use a new ID after changing them.

**Scale.** Stay within the user's intended workload and model budget. Default Runner concurrency is eight. Raising it needs host resources and provider capacity, so choose it from measured workload behavior, not from input count.

Done when the Batch ID and job count match the intended work, and every job has ended or its state is explained.

## 5. Check and report

Read a sample beside its sources, also when some jobs failed, and sort it as in the pilot: some ordinary outputs, and those most likely to be wrong, such as ones with nulls, notes or unusual inputs. Where jobs return files, also check that none is missing, and open some.

Done when you have reported: submitted count, outcomes by kind, output paths, unresolved failures, and which outputs you read beside their sources, with what you found. A submission that returned successfully is not a completed batch.

## What jobs can reach

The model is set per Batch; the rest is set per Runner by its operator and applies to every job on it.

- **Model**: one per Batch, not per job. Images among a job's inputs, and PDF pages the agent renders, reach the model as images, so those jobs need a model that accepts images.
- **Commands**: by default they reach the public internet. The Runner's host and local or private addresses are refused unless the operator opened specific ranges. Consult the [Runner network documentation](https://github.com/elflodge/elflodge/blob/main/apps/runner/README.md#network) for restrictions, exceptions and proxy limitations.
- **Web pages**: the Runner image includes pi-web-access, whose `fetch_content` reads web pages. Agents read PDFs with `pdftotext` and `pdftoppm`, downloading those on the web first; without network, give them as Input files.
- **Search**: configured separately from the image and from the network. By default only jobs whose model runs on a ChatGPT subscription (provider `openai-codex`) can search, through that subscription. An operator can name search providers instead, which may incur charges outside the job's model budget, or supply custom settings, in which case the subscription default does not apply.
- **`RUNNER_NETWORK=none`**: commands get no network and `fetch_content` is off. If search is enabled, it still works, with the page text a provider returns beside its results, but no page is fetched. Describe such a Runner by these three facts.

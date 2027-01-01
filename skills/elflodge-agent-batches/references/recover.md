# Recover a Batch

For a Batch that already exists, or a wait that ended with an exit code other than `0`. Its jobs are on the hub, so work from its ID.

## See where it stands

`batches get --id ID` shows the Batch and how many jobs are in each state. When a waiter ended, its exit code says why:

- `0`: all jobs succeeded.
- `1`: a job failed, the Batch was cancelled or its breaker paused it, or saving results failed. Read the actual reason before acting: `batches get --id ID` for the Batch, `jobs get --id JOB_ID` or `jobs events --id JOB_ID` for a job. For a paused Batch, address the cause, then follow the CLI's resume guidance.
- `124`: the wait timed out. The Batch is intact and its jobs may still be running.
- `130` / Ctrl-C: waiting stopped, not the Batch.

## Collect the results

Download the files each job's agent returned before its `pruneAfter`, 30 days after the job's end: the hub then deletes them with the job's input and events, and the job shows `prunedAt`. A job without `pruneAfter` keeps them. Outputs stay.

**With the original command and its files at hand**, repeat the command exactly: the same ID, inputs, instructions, schema and limits, with `--wait` and a fresh `--output-dir`. With `--each`, give the same paths too: a job's `customId` is its path, so the same file at another path is submitted as a new job. A directory that already holds `output.jsonl`, `error.jsonl` or `artifacts` is refused, including after a partial save; keep those files as evidence.

**Without them, or with a key that can only read**, read the jobs from the hub. Do not rebuild the submission: the hub refuses other content for a job it has, and with `--each`, a file at a new path becomes a new job.

- `jobs list --batch-id ID` lists the Batch's jobs, each with its `id` and `customId`. While `hasMore` is true, read on with `--after` and the last `id`.
- `jobs get --id JOB_ID` prints a job, with its output if it succeeded and its failure if it failed, and `jobs wait --id JOB_ID` waits for one that is still running.
- `jobs download --id JOB_ID --output-dir DIR` saves the files a succeeded job's agent returned. Give each job its own folder, as two can hold a file of the same name.

## See what the jobs were given

To check outputs, or to prepare a new run, when the sources were not kept:

- `batches agent --id ID` prints the Batch's instructions and schema.
- `jobs inputs --id JOB_ID` prints a job's input text and its list of files.
- `jobs download --id JOB_ID --input-files --output-dir DIR` saves those files, again in a folder per job.

Ask the user only for what the hub does not have. Then go back to the skill: to [the pilot](../SKILL.md#3-pilot) if this Batch was one, where every output is read, and otherwise to [Check and report](../SKILL.md#5-check-and-report).

## Rerun with care

A job that failed with `journalLost` had a missing or stale journal, and can resume only once its operator restores that journal on its Runner, and only until the job's `resumableUntil`. Its agent may already have done part of the work, including anything it sent outside the workspace. Inspect completed work and possible external effects before proposing a rerun, and report the affected IDs and unresolved effects. A resubmission under a new ID is a fresh execution, not a continuation.

`stack stop` preserves local data. `stack delete` destroys volumes and credentials without confirmation and is never a recovery step.

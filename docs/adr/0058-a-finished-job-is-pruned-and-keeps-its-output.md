# A finished job is pruned, and keeps its output

A hub keeps a finished job for good, with what it came to: its output, or why it failed, its custom ID, labels, status, times and usage. `JOB_DATA_RETENTION_DAYS` after the job ended, the hub prunes it: it deletes the job's bulky data, which is its input text, Input files, events and artifacts. At 0 it never does. A job that is queued, running or paused keeps everything, however old. The setting means the same wherever files are; only its default differs, 30 days with a folder and 0 with a bucket (ADR 0031).

## Why

- **On a disk, something has to go.** Postgres holds events and inputs, and files are often in a folder on the same disk (ADR 0031). Things went only when somebody deleted jobs one at a time, and a full disk stops every job. Pruned after 30 days, the data levels off at a month's worth: 500 jobs a day with 1 MB of artifacts each settle at about 15 GB, where they would fill a 40 GB disk in 80 days.
- **The line runs between what stays small and what can be large.** An output is usually a small JSON value: 2 KB on average over runs of the repository's examples, which is 1.5 GB a year at 2,000 jobs a day. Nothing limits it, as an agent can submit a file as its output, but one is large only where the job was run to produce it. A failure message has at most 4,096 characters. An input can be a whole document pasted in, up to 16 MiB a request, so it goes with the Input files, which it stands in for. Artifacts may take 100 MiB a job, and events grow with every step.
- **The output is what the job was run for.** Adding the job again answers with the same job and does not run it, so an output that went could not be had again under its ID. Jenkins and Airflow likewise keep results until somebody removes them, and GitLab keeps a job's history and log while its artifacts expire after 30 days.
- **The job itself must stay.** A repeated submission is recognised by the job's custom ID and content hash: without the row, a retried `batches submit` would run a month-old Batch again and pay for it again. Lists, a Batch's counts and its cost read it too.
- **The default follows what fills up.** A full disk stops every job, while a bucket does not fill and is connected to keep things; a deletion cannot be undone. One default for both would fill disks or delete what somebody meant to keep.
- **Thirty days** outlasts a holiday.
- **At least eight days**, past the seven in which a job can be resumed (ADR 0057), so no job that can still run loses what it needs.
- **A setting**, as some must delete by a deadline and others have a large disk. Without one, people would reach for the bucket's own expiry rules, which delete by a file's age files the hub still names, and that several jobs can share.
- **Counted from when the hub recorded the latest end**, as the seven days are. A resumed job starts afresh at its next end.

## How it is kept

The hourly sweep takes the jobs that are due, a thousand at a time, and sets `job.prunedAt` in the same statement. The Blob sweep that follows deletes the files nothing else uses; a file another job, or a recent upload, still needs stays.

`prunedAt` lets every reader tell pruned data from data that never was: a job may have had no input text or no artifacts. Reading it answers `410 Gone`. When a job will be pruned is worked out from the rule (`pruneAfterOf`), not stored on the job, so a change of the setting reaches every job not pruned yet, where Gitea's applies only to later artifacts: whoever must delete by a deadline needs the old ones gone too.

`prunedAt` and `pruneAfter` say what the hub does, not what goes, so what counts as bulky can change without renaming an API field. The setting is named as other projects name theirs, such as Gitea's `ARTIFACT_RETENTION_DAYS`; it says job data, as `JOB_RETENTION_DAYS` would promise that the job goes too.

Adding jobs checks the files of the new ones only. A job already in the Batch is compared by its content hash, so a repeat is answered even after its files are gone.

## Considered options

- **Deleting the output too**, as [Anthropic's batches](https://platform.claude.com/docs/en/build-with-claude/batch-processing) do after 29 days. A hosted service passes results on; here the hub is the submitter's own database, and the output costs little to keep.
- **Keeping the input text.** An old output is easier to judge beside it, but a few pasted documents a day fill the disk.
- **Drawing the line by size**, so that a short input stays. Whether an old job still has its input would depend on a number nobody remembers.
- **Deleting the whole job.** Simpler, but a repeated submission would run it again.
- **Keeping everything by default in a folder too.** The default decides for whoever never looks, and ends in a full disk.
- **A hub that always keeps everything by default, with 30 days set in `compose.yaml`.** One default in the code, but whoever turns that hub to a bucket would keep the 30 days without noticing.
- **Words such as `30 days` or `never`.** Clearer than 0, but the setting's name already says days, and Gitea's 0 deletes nothing either.
- **Seven days, as on the Runner.** Enough to resume, shorter than a normal absence.
- **No column**, telling a pruned job by what is absent or by its age. A job that never had an input would look pruned, and a longer period would promise data that is already gone.

## Consequences

- With a folder, the first sweep after the upgrade prunes every job that ended more than 30 days ago, unless the operator sets another retention first.
- Once its job is pruned, an output can be read but not checked against its input, unless the submitter kept it.
- An output with personal data stays until its job is deleted, and so do large outputs.
- A very heavy user can still fill a disk within 30 days: at 2,000 jobs a day with 1 MB of artifacts each, 40 GB fills in 20. A shorter retention is then the relief.
- `batches submit --wait --output-dir` saves results when the whole Batch has settled. In a Batch that stays open for longer than the retention, the first artifacts are gone by then: the command still saves the outputs, and says for how many jobs any artifacts are gone.

## When to reconsider

A limit by size, when 30 days' data often does not fit a disk. Keeping outputs, when they turn out large enough to matter.

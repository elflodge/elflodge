# A finished job's content is deleted after 30 days, and its record stays

Thirty days after a job ended, the hub deletes its content: its input, Input files, events, failure message, output and artifacts. The job itself stays, with its custom ID, labels, status, failure reason, times and usage, and says when its content went. A job that is queued, running or paused keeps everything, however old. There is no setting.

## Why

- **Postgres holds all of it, and it only grew.** Content went only when somebody deleted jobs one at a time, and a full database stops every job. Deleted after 30 days, it levels off at a month's worth: 500 jobs a day with 1 MB of artifacts each settle at about 15 GB, where they would fill a 40 GB disk in 80 days.
- **The record is small, and others depend on it.** A repeated submission is recognised by the job's custom ID and content hash: without the row, a retried `batches submit` would run a month-old Batch again and pay for it again. Lists, a Batch's counts and its cost read it too.
- **Thirty days** outlasts a holiday, as the hub may hold the only copy of results that cost money. Batch services keep theirs about as long: [Anthropic's](https://platform.claude.com/docs/en/build-with-claude/batch-processing) are available for 29 days, after which the batch can still be seen and its results cannot. It is far past the seven days in which a job can be resumed (ADR 0057), so no job that could still run loses what it needs.
- **Counted from when the hub recorded the latest end**, as the seven days are. A resumed job starts afresh at its next end.

## How it is kept

The hourly sweep empties the jobs that are due, a thousand at a time, and sets `job.contentExpiredAt` in the same statement. The Blob sweep that follows deletes the files nothing else uses; a file another job, or a recent upload, still needs stays.

`contentExpiredAt` lets every reader tell deleted content from content that never was: an input or output may be absent for a job that had none. The content's endpoints answer `410 Gone`, and the rest of the API shows the job as before. When content will go is worked out from the rule (`contentExpiresAtOf`), not stored on the job, so a different period would reach every job that still has its content.

Adding jobs checks the files of the new ones only. A job already in the Batch is compared by its content hash, so a repeat is answered even after its files are gone.

## Considered options

- **Deleting the whole job.** Simpler, but a repeated submission would run it again.
- **Keeping content until somebody deletes it.** The default decides for whoever never looks, and ends in a full disk.
- **A setting for the period.** Nobody has needed another number yet, and a period can be added without changing what this does.
- **Seven days, as on the Runner.** Enough to resume, shorter than a normal absence.
- **No column**, telling deleted content by its absence or by the job's age. A job that never had an input would look expired, and a longer period would announce content that is already gone.

## Consequences

- At the first sweep after the upgrade, the content of every job that ended more than 30 days ago goes. Operators who need it must save it first.
- A very heavy user can still fill a disk within 30 days: at 2,000 such jobs a day, 40 GB fills in 20. Deleting jobs by hand is then the only relief.
- `batches submit --wait --output-dir` saves results when the whole Batch has settled. In a Batch that stays open for over 30 days, the first results are gone by then: the command lists those jobs in `error.jsonl` and exits with 1.
- A Batch's instructions and schema stay with the Batch.

## When to reconsider

The fixed period, when somebody needs another number, or when a month's content no longer fits the disk.

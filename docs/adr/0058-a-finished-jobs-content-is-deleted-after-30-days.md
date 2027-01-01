# A finished job's content is deleted after 30 days, and its record stays

Thirty days after a job ended, the hub deletes its content: its input, Input files, events, failure message, output and artifacts. The job itself stays, with its custom ID, labels, status, failure reason, times and usage, and says when its content went. A job that is queued, running or paused keeps everything, however old. There is no setting.

## Why

- **Postgres holds all of it, and it only grows.** A short extraction job leaves about 15 KB, and artifacts may add 100 MiB to one job. At 2,000 jobs a day with 1 MB of artifacts each, a 40 GB disk is full in under three weeks, and a full database stops every job. Until now content went only when somebody deleted jobs one at a time.
- **The record is small, and others depend on it.** A repeated submission is recognised by the job's custom ID and content hash: without the row, a retried `batches submit` would run a month-old Batch again and pay for it again. Lists, a Batch's counts and its cost read it too.
- **Thirty days** covers a monthly routine, such as collecting results at the end of a month, and is far past the seven days in which a job can be resumed (ADR 0057), so no job that could still run loses what it needs.
- **Counted from when the hub recorded the latest end**, as the seven days are. A resumed job starts afresh at its next end.

## How it is kept

The hourly sweep empties the jobs that are due, a thousand at a time, and sets `job.contentExpiredAt` in the same statement. The Blob sweep that follows deletes the files nothing else uses; a file another job, or a recent upload, still needs stays.

`contentExpiredAt` lets every reader tell deleted content from content that never was: an input or output may be absent for a job that had none. The content's endpoints answer `410 Gone`, and the rest of the API shows the job as before. When content will go is worked out from the rule (`contentExpiresAtOf`), not stored on the job, so a different period would reach every job that still has its content.

Adding jobs checks the files of the new ones only. A job already in the Batch is compared by its content hash, so a repeat is answered even after its files are gone.

## Considered options

- **Deleting the whole job.** Simpler, but a repeated submission would run it again.
- **Keeping content until somebody deletes it.** The default decides for whoever never looks, and ends in a full disk.
- **A setting for the period.** Nobody has needed another number yet, and a period can be added without changing what this does.
- **Seven days, as on the Runner.** Enough to resume, too short to collect a month's results.
- **No column**, telling deleted content by its absence or by the job's age. A job that never had an input would look expired, and a longer period would announce content that is already gone.

## Consequences

- At the first sweep after the upgrade, the content of every job that ended more than 30 days ago goes. Operators who need it must save it first.
- A very heavy user can still fill a disk within 30 days, and has only deletion by hand until the period can be set or content can live outside Postgres.
- `batches submit --wait --output-dir` saves results when the whole Batch has settled. In a Batch that stays open for over 30 days, the first results are gone by then: the command lists those jobs in `error.jsonl` and exits with 1.
- A Batch's instructions and schema stay with the Batch.

# A closed job is archived in the bucket

A hub that keeps files in a bucket (ADR 0031) also moves each job's input text and events there, once the job is closed: it has ended and can no longer be resumed (ADR 0057). Such a hub prunes nothing. A hub that keeps files in a folder archives nothing, and prunes a finished job after 30 days (ADR 0058).

## Why

- **A bucket has room, and the database does not.** Pruning exists because events, inputs and files fill a disk. With a bucket, only what is in Postgres still does, and what is large there is events and input text. Once they are out, nothing has to be deleted, and whoever connects a bucket expects it to keep things.
- **Events start in Postgres** because they arrive every few seconds, are acknowledged once committed, and are read while the job runs (ADR 0014). A bucket cannot append to a file.
- **They move when the job is closed**, as nothing can add to them any more: one file, written once. That is at the next hourly sweep for a job that succeeded, and after seven days for one that can be resumed.
- **A folder would gain nothing.** It is usually on the same disk as the database, and everything in it goes after 30 days either way.

## How it works

The archive is one file of JSON Lines: a line `{"input": …}`, where the job had an input text, then a line for each event. It is a Blob that only its job uses, in `job.archiveSha256`, so writing it, deleting it with its job and clearing up after a crash need nothing of their own. In the transaction that records it, `job.input` becomes null and the job's event rows are replaced by a few that say which bytes of the archive hold which events, up to 1 MiB each, or one report where that is larger. A read then works as before, but fetches its rows' text from the bucket by byte range. A page can hold fewer events than asked for where a row ends, as it already could after a very large report; `hasMore` says so.

The sweep archives up to 4,000 jobs, one after another, for up to ten minutes, and leaves the rest to the next: Cloudflare stops a Cron Trigger after 15 minutes and 10,000 requests. A job that fails stays in Postgres, readable, and is tried again.

An archived job is never pruned, even by a hub that has since moved to a folder: it was kept for good.

## Considered options

- **Archiving in a folder too**, so that both stores work alike. More writing for no more room.
- **Archiving while a job runs**, in parts. It would keep Postgres smaller under very long jobs, but each part needs its own file, and a resumed job more of them.
- **Keeping the input text in Postgres.** Simpler by a line, but an input can be a whole document, and would stay for good.
- **Pruning with a bucket as well**, or a setting for it. Deleting what somebody meant to keep cannot be undone, where keeping too much can. A period can be added when somebody needs one.
- **Compressing archives.** Events shrink to a fraction, but a page could then not be read by byte range, nor the file with the store's own tools.
- **A file per MiB**, without byte ranges. More files to write, track and delete.

## Consequences

- While the bucket is down, closed jobs' inputs and events cannot be read, and new ones wait in Postgres.
- What is never deleted includes personal data. Whoever must delete it deletes the job.
- Postgres still grows by each job's row, its output and a few rows more.

## When to reconsider

A period after which archived jobs go, when somebody has to delete by a deadline. Archiving several jobs at once, when jobs close faster than one sweep archives them.

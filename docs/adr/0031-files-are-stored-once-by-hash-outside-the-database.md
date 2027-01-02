# Files are stored once by hash, outside the database

The hub keeps the bytes of Input files and artifacts in a file store: a folder on its disk in Docker, or an S3-compatible bucket on either platform. Postgres keeps what the hub knows about them: a `blob` row per content, with the SHA-256 and size of its bytes, and an `upload` row, whose ID names the file. Content is stored once however many jobs use it, and a job's `inputFile` or `artifact` row names its blob by hash.

## Why

- **A file gains nothing from a database.** It arrives whole, never changes, and nothing searches it. In Postgres it was written to the log and the table, sat in every backup, and filled the disk that every job depends on. Events do gain from it: they arrive every few seconds, are read while a job runs, and are acknowledged once committed (ADR 0014).
- **A folder needs no more setup than Postgres did.** Compose and `elflodge stack` mount a volume for it, so a first start stays one command.
- **A bucket grows, and several machines can reach it.** Workers have no disk, so there the hub needs one. Any S3-compatible store will do, such as Cloudflare R2, through the same calls on both platforms.

## How it works

`S3_BUCKET` names a bucket, and `DATA_DIR` the folder used without one. There is no setting for the kind: naming a bucket chooses it, where a separate switch could be forgotten and leave the hub on its folder. There is no default either, and the hub does not start with neither: a platform whose disk is lost with each deployment would lose files silently. A bucket's other settings without its name are refused, as the hub would otherwise use its folder unnoticed. The hub tries a folder as it starts, but not a bucket: an outage of the bucket should not keep the hub from starting. The image does not set `DATA_DIR` either, as only whoever starts the container knows whether `/data` is a volume.

An upload's row is written first, then its file, then, in one transaction, the blob and what uses it. The bytes are hashed on their way to the store and are never held whole, which Workers' 128 MB of memory would not allow. A file's name is used once, so the file of a deleted blob can go at any time without touching a later upload of the same bytes.

Deleting a job deletes, in the same transaction, the blobs nothing else uses: no other job or Batch, and no Organization's upload under seven days old. It locks them before deleting the job and deletes them in a later statement. Their uploads stay, without a blob, as the record of files still to delete: the hourly sweep deletes up to 4,000 files, as Cloudflare allows an hourly task 10,000 requests, each before its row. It leaves the rest, and those the store could not delete, to the next sweep. The file of an upload that was cut off, or failed its check, is deleted at once, and by the sweep a day later if that failed.

A submission locks the blobs it names with a key-share lock, in the order of their address as the deletion locks them, so a submission that waits for a deletion finds the blob gone and refuses the file, a deletion that waits for a submission keeps it, and submissions sharing a blob go on together. An upload's publication inserts the blob, or locks the one stored with an update's lock, so it waits for a deletion and stores the blob afresh.

An answer lists each of a job's files to its Runner by path, digest and size, never its bytes (ADR 0026). The Runner downloads each in one response, checks its size and SHA-256, and only then moves it into `inputs/`. It downloads before the job's journal opens, and only when no journal exists, so a resumed or recovered job keeps the agent's edits to its files. A file that cannot be downloaded within five minutes of trying fails the job with `runFaulted`, naming the file.

## Considered options

- **Postgres, in rows of 1 MiB**, as before. One thing to back up, but the files grow the database until it is full, and files over 100 MiB would need a resumable upload store of our own.
- **Postgres, and a bucket where one is configured.** Two ways of storing files, both to be tested for good, where the folder already spares a first start the bucket.
- **Postgres first, and the bucket later**, moved by a sweep. An outage of the bucket would not stop a delivery, but every file would be written twice and still pass through the database.
- **A bucket only**, with an S3 server in the local stack. One store to test, but another service for everyone to run, secure and upgrade.
- **R2's binding on Workers.** No keys to set, but a second adapter beside the S3 one that Docker needs anyway.
- **A file store library**, as FlyDrive, Flystorage or Files SDK. The first two do not run on Workers, and the last holds a whole upload in memory. The hub needs three calls, and takes them from AWS's own client, `@aws-sdk/client-s3`.
- **`aws4fetch`**, which only signs requests for `fetch`. It loads in about 1 MiB of memory, where AWS's client takes about 15 MiB once per hub, but leaves the bucket's address, the store's refusals and retries after a dropped connection to about 40 lines of our own. `s3mini` leaves most of them too.
- **Signed URLs, so that bytes pass the hub by.** The hub checks the SHA-256 of what it stores, and a store on a private network is not reachable by callers.
- **Compressing files.** Text would take a fraction of the space, but the files could not be read with the store's own tools, and many are compressed already.
- **Naming files by their hash.** A delete that is late, or tried again, could then remove the file of a later upload.

## Consequences

- **Backups cover both stores.** A database restored to an earlier time can name files that were deleted since; those downloads fail.
- **The store is on the path of every job with files.** While it is down, uploads and downloads fail. A Runner tries for five minutes, and then the job fails or its agent is told.
- **A full folder stops uploads**, and events too where the database is on the same disk.
- **Bytes outlast a deletion** by up to an hour, or longer where thousands of files go at once.
- Files the database held before are not moved: the migration deletes them.
- A file lost from the store stays lost while its blob has a row: uploading the same content again keeps the blob as it is.

## When to reconsider

- Upload in parts when files must be larger than one request carries, or must resume.
- Keep a bucket only if running several hubs becomes usual: they cannot share a folder.

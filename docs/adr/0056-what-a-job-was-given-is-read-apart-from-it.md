# What a job was given is read apart from the job

An output is judged beside what it was made from. The hub gives that back in three reads: `GET /batches/{id}/agent`, what the agent was told; `GET /jobs/{id}/inputs`, the job's input text and the list of its Input files; and `GET /jobs/{id}/inputs/{path}`, one file's bytes.

## Why

- **Apart from the job and the Batch.** What was given never changes, while the job and the Batch are read every few seconds and answer every control. Instructions may take most of a 16 MiB request, and a job may have thousands of files.
- **The agent with its Batch.** Every job of a Batch has the same one, so a reader going through its jobs reads it once.
- **With the permission that reads the output,** `job:read`. It already shows the job's Events, which hold the input text.

## Showing a file in the browser

A link to a file opens it, as a reader on a phone needs, on the origin where members' sessions are. Any key that may add jobs can upload the file, so the hub decides how it is shown:

- A PDF, a common image and text are shown, text always as plain text. Everything else, SVG included, is saved. GitLab and Gitea draw the same line.
- The type comes from the file's name. With `nosniff`, a file named for another type fails to show. Storing the type its uploader gave would let the uploader name an unsafe one. Reading it from the bytes would show files without an extension, at the cost of parsing hostile content.
- The policy lets nothing run or load. A PDF is served without the policy's sandbox, since not every browser's viewer works in one.

An artifact is always saved, whatever its type (ADR 0055).

## When to reconsider

- Let the Batch's agent list its own files once a Batch can have them.
- Answer range requests if large PDFs prove slow to open.
- Read the type from the bytes if callers often submit files without extensions.

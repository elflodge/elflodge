# What a job was given is read apart from the job

An output is judged beside what it was made from. The hub gives that back in three reads: `GET /batches/{id}/agent`, the Batch's instructions, Output contract and limits; `GET /jobs/{id}/inputs`, the job's input text and the list of its Input files; and `GET /jobs/{id}/inputs/{path}`, one file's bytes.

## Why

- **Apart from the job and the Batch.** What was given never changes, while the job and the Batch are read every few seconds and answer every control. Instructions may take most of a 16 MiB request, and a job may have thousands of files.
- **The agent with its Batch.** Every job of a Batch has the same one, so a reader going through its jobs reads it once.
- **With the permission that reads the output,** `job:read`. It already shows the job's Events, which hold the input text.

## Showing a file in the browser

A link to a file opens it, as a reader on a phone needs, on the origin where members' sessions are. Any key that may add jobs can upload the file, so the hub decides how it is shown:

- A PDF, a common image and text are shown, text always as plain UTF-8 text. Everything else is saved. So is SVG, which can carry a script; GitLab does the same.
- The type comes from the file's name. With `nosniff`, a browser never takes a file for a page or a script, whatever it holds. Storing a type its uploader gave would let the uploader choose an unsafe one. Reading it from the bytes would show files without an extension, at the cost of parsing hostile content.
- One policy, which forbids scripts and loading anything, covers every file. It has no sandbox, which breaks showing a PDF in at least Safari, by a comment in Gitea's source. A PDF's own scripts run only in the browser's viewer, which gives them no access to the hub: in Chromium and Firefox they could show a dialog and send nothing.

An artifact is always saved, whatever its type (ADR 0055).

## When to reconsider

- Let the Batch's agent list its own files once a Batch can have them.
- Answer range requests if large PDFs prove slow to open.
- Read the type from the bytes if callers often submit files without extensions.

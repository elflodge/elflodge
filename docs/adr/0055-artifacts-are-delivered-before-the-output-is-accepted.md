# Artifacts are delivered before the output is accepted

A job's agent gives its caller files by putting them in its Workspace's `artifacts` folder. When it submits its output, its Runner uploads every file there to the hub, and only then accepts the output. (The sandbox's listing leaves out, unsaid, a file whose name is not valid UTF-8, and what is no file, such as a pipe.) The job's success lists them, and the API, the CLI and the dashboard download them.

## Why

- **Before the output is accepted**, because the agent is still there. A file that is too large, or a link, is refused as a wrong output is, and the agent corrects it. A job that has succeeded has delivered every file it lists, so no state "succeeded, files missing" exists for callers to handle. Uploading after the job ended was ruled out for that state, and for the work a Runner would owe for a job it no longer holds.
- **A folder rather than a list the agent gives**, because a file written by a script needs no further step, and a forgotten entry would lose a file without anybody noticing.
- **Only for a job that succeeded.** A failed job's files are unfinished work of unknown worth. They stay in its Workspace, where resuming the job finds them and can deliver them. Uploading them would need its own answers for a Runner that is stopping, a sandbox that is gone and a job over its timeout.
- **Read through the job's sandbox**, because the agent chose what is in the folder: a link made to a file on the host reaches only what the agent could read anyway.
- **Always downloaded as an attachment**, with a policy that runs nothing. The hub serves members' sessions from the same origin, and an agent that read a hostile page can write any HTML.

## In the database

- `artifact` is apart from `inputFile`: a caller's rows are written with the job and never change, and an agent's come while it runs and may be replaced. Both name a Blob, which stores equal content once.
- A row's key includes the content, so an upload that arrives late adds a row and never replaces the corrected file. The report that ends the job keeps the rows its success lists and deletes the others. Where the hub ends a job itself, as when a paused one is cancelled, its hourly sweep deletes them.
- An artifact keeps its Blob but does not let the Organization name the Blob in new jobs, so deleting the job deletes the content.

## Limits

A job leaves at most 1,000 files and 100 MiB in all, the size of the largest Input file. An upload may take as long as its size needs at 64 KiB/s and is made again for five minutes while the hub does not answer; the agent then gets an error and may submit again.

A download is one response, so that a link in a browser saves the file, where a Runner fetches an Input file by the chunk (ADR 0031). Its CPU time grows with the file, so on Cloudflare it needs the paid plan, as an upload already does.

## When to reconsider

- Upload in parts when jobs need files larger than one request carries.
- Offer a failed job's files when callers need them without resuming the job.

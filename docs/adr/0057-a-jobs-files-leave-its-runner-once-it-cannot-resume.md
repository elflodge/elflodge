# A job's files leave its Runner once it can never be resumed

A job's journal and Workspace exist to carry the job on. Once nothing can, its Runner removes them: when the job succeeds, and, for a job that failed or was cancelled, when its Batch is cancelled. Jobs that failed in a Batch still open keep theirs until they are deleted. There is no setting.

## Why

- **The disk fills within hours.** A mixed workload left 2.7 MB per finished job on its Runner. At 2.6 jobs a second that is 38 GB in an hour and a half to two hours, and then every job on the host fails.
- **Nothing reads them.** A succeeded job is never resumed, a cancelled Batch resumes none of its jobs, and no API reaches a Workspace. The output, artifacts and events are at the hub before the job counts as succeeded (ADR 0055), so the files are only copies and scratch work.
- **The hub asks, the Runner does not decide.** A Runner cannot tell a success the hub has stored from a run the hub dropped for another reason, and a Runner that stops in between would forget. The hub already lists the deleted jobs whose files a Runner owes the deletion of, until it confirms them (ADR 0026); these jobs join that list.

## How it is kept

`job.runnerFilesStatus` is `removing` from the moment the job can never be resumed and `removed` once its Runner confirms. A Batch's cancel and a report that ends a job both lock the job first, so whichever comes second sees the other, and no job is missed.

It says nothing about the job's content at the hub, which goes at another time and in one transaction, with nobody to wait for.

## Considered options

- **A row in `jobDeletion`**, as a deletion records. Deleting the same job later would need a second one, and its confirmation marks the job's Usage record as the deletion's.
- **No column for what is owed**, working it out from the job and its Batch. Each answer to a Runner would read all its resumable jobs: 32 ms with 18,000 of them, for an empty list.
- **Keeping the files of jobs that ended before the upgrade.** They fill the disk as the others do, and would need a rule of their own.

## Consequences

- A hub restored from an older backup cannot be sent again the end of a job whose files are gone. Where the backup holds some of the job's events, the job fails with `journalLost` (ADR 0040); where it holds none, the job runs again from its start.
- An answer lists at most 100 jobs, the oldest first. A file the Runner can never delete keeps its place in that list, and the Runner logs each attempt.
- Files of failed jobs in open Batches still add up. A limit on how long a failed job can be resumed would bound them, and would set the same column.

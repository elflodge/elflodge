# A job's files leave its Runner once it can never be resumed

A job's journal and Workspace exist to carry the job on. Once nothing can, its Runner removes them: for a job that succeeded, as soon as the hub has stored the success; for a job that failed or was cancelled, within the hour after its Batch is cancelled, or after it ended if it never started. A failed or cancelled job in a Batch still open can be resumed for seven days, and keeps its files that long. A paused job has no limit. There is no setting.

## Why

- **The disk fills within hours.** A mixed workload left 2.7 MB per finished job on its Runner. At 2.6 jobs a second that is 38 GB in an hour and a half to two hours, and then every job on the host fails.
- **Nothing reads them.** A succeeded job is never resumed, a cancelled Batch resumes none of its jobs, and no API reaches a Workspace. The output, artifacts and events are at the hub before the job counts as succeeded (ADR 0055), so the files are only copies and scratch work.
- **Seven days to resume**, because the files of failed jobs fill the disk too, only more slowly. Resuming is for lifting a cause, such as a spent budget or a provider's outage, and carrying on. A week covers a weekend and the days to notice, and is how long an unused upload is held. Fourteen days, as AWS Step Functions gives to redrive a run, would halve how many failures a day a disk can take: seven days allow about 2,000 on 38 GB.
- **Counted from when the hub recorded the end**, in the job's latest Usage record. The job's `endedAt` is its Runner's clock and may arrive days late, when the time would be over before anybody could see the failure.
- **The hub asks, the Runner does not decide.** A Runner cannot tell a success the hub has stored from a run the hub dropped for another reason, and a Runner that stops in between would forget. The hub already lists the deleted jobs whose files a Runner owes the deletion of, until it confirms them (ADR 0026); these jobs join that list.

## How it is kept

`job.runnerFilesStatus` is `removing` once the hub asks for the files to go and `removed` once the Runner confirms. The report of a success sets it, because successes fill the disk fastest. The hourly sweep sets it for every other finished job that cannot be resumed, by one rule, whatever ended the job or closed its Batch. It also finds the jobs that ended before the upgrade, and those the previous release ends on Workers while an upgrade spreads.

It says nothing about the job's data at the hub, which is pruned or archived at another time and in one transaction, with nobody to wait for.

## Considered options

- **A row in `jobDeletion`**, as a deletion records. Deleting the same job later would need a second one, and its confirmation marks the job's Usage record as the deletion's.
- **No column for what is owed**, working it out from the job and its Batch. Each answer to a Runner would read all its resumable jobs: 32 ms with 18,000 of them, for an empty list.
- **Setting the status in every place that closes a job**: a report, a Batch's cancel and the migration. Each needs the rule again, a job ended by the previous release during an upgrade is missed for good, and a cancel that also writes its finished jobs can deadlock with a late report of one.
- **The sweep alone, for successes too.** At 2.6 jobs a second an hour of them leaves 25 GB.
- **Keeping the files of jobs that ended before the upgrade.** They fill the disk as the others do, and would need a rule of their own.

## Consequences

- A hub restored from an older backup cannot be sent again the end of a job whose files are gone. Where the backup holds some of the job's events, the job fails with `journalLost` (ADR 0040); where it holds none, the job runs again from its start.
- An answer lists at most 100 jobs, the oldest first. A job whose files the Runner cannot delete keeps its place in that list, and the Runner logs each attempt; a hundred such jobs would stop the removals, and point to a fault of the host.
- Until when a job can be resumed is one expression (`resumableUntilOf`): the API shows it as `resumableUntil`, a resume is refused without it, and the sweep removes the files of the jobs that have none. It waits an hour past the seven days, so that it cannot take a job resumed at the last moment for one left alone.
- More failures than the disk holds in a week still fill it. Removing the oldest first when space runs low would need Runners to report their free space.
- A setting for the seven days can come when somebody needs another number.

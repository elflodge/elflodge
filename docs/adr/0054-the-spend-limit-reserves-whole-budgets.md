# The spend limit reserves each job's whole budget

An Organization can set a monthly spend limit. A job is placed on a Runner only while these fit under it together: what the month has cost, what every job already placed may still cost under its model budget, and what this job may still cost under its own. Nothing is stopped by the limit: it decides only what starts.

## Why

The limit is for work nobody is watching, so it must hold without anybody acting, and also while a Runner is disconnected. Once a job is placed, its Runner alone keeps it to its budget, and the hub may hear nothing from it for hours. Counting the whole budget at placement is what the hub can guarantee by itself. What a running job spends past its own budget, usually its last model call, passes the limit too.

- **Counting only what is already spent** was ruled out: with 8 slots and jobs of 10 USD, a Runner could start 80 USD of work with a cent left.
- **Stopping running jobs at the limit** was ruled out: it loses work already paid for, and cannot reach a disconnected Runner.

The cost is that jobs with budgets far above what they use wait although money is left. The Usage page says so when jobs wait, and a lower model budget is the remedy.

Removing a Runner ends its jobs and frees what was set aside for them, although a host cut off from the hub may work on until it learns of it. Removal is how a member says a Runner is gone.

## The month

The month is a calendar month in UTC. A Usage record counts in the month it was recorded, by the database's clock that dates it (ADR 0044). What unfinished jobs have cost since their last record counts in the current month, so a run that crosses into a new month counts there whole when it ends. A job paused since an earlier month counts nothing until it is resumed or ends, when its earlier cost counts too: the month's figure can then pass the limit, though what was spent in the month did not. While a resumed job waits, that cost takes up room, as the hub no longer knows when it was spent; cancelling the job clears it at the next month. A budget with no reset would stop regular use until somebody added to it.

## Order

The oldest job that fits goes first. One that does not fit waits and holds back nobody. With equal budgets this is the plain order of the queue. Slurm does the same with jobs blocked by an association's limit unless [`assoc_limit_stop`][slurm] is set, and so does Kueue's default, [`BestEffortFIFO`][kueue].

The cost is that a job with a large budget can wait behind a stream of small ones, until fewer of them run, the small ones are paused or the limit is raised. A job that may still cost more than the whole limit waits, also in a new month, until the limit is raised or it is paused and resumed with a lower budget.

**Holding back every job behind the first that does not fit** was ruled out. A resumed job runs only on the Runner that has its journal, so other Runners would either overtake it or, while that Runner is away, all wait for it. A job that needs more than the month can still free would stop the queue until the next one. And the reason a job waits would be another job, where now it is always its own budget.

## In the database

- `organizationSettings` holds the limit in a table of the hub's own, apart from Better Auth's `organization`. Placement locks this row, which nothing else but a change of the settings does.
- The lock is taken in a statement before the one that places. Two Runners that sync at once would otherwise each count the same room, and a lock inside the placing statement would leave it reading the snapshot from before its wait. Without a limit, no lock is taken, so jobs being placed at the moment one is first set may go uncounted by a placement beside them.
- What the month has cost is summed from its Usage records when a placement or a waiting job needs it, rather than kept as a running total that could disagree with them. The index on `recordedAt` makes that about 2 ms for 10,000 job ends a month and 20 ms for 100,000.

## When to reconsider

- Keep a running total once a month reaches many hundreds of thousands of job ends.
- Offer holding the queue as a setting if jobs with large budgets wait for days while newer ones start.

[slurm]: https://slurm.schedmd.com/slurm.conf.html#OPT_assoc_limit_stop
[kueue]: https://kueue.sigs.k8s.io/docs/concepts/cluster_queue/#queueing-strategy

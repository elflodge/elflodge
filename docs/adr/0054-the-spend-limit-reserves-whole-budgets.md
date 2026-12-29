# The spend limit reserves each job's whole budget

An Organization can set a monthly spend limit. A job is placed on a Runner only while these fit under it together: what the month has cost, what every job already placed may still cost under its model budget, and what this job may still cost under its own. Nothing is stopped by the limit: it decides only what starts.

## Why

The limit is for work nobody is watching, so it must hold without anybody acting, and also while a Runner is disconnected. Once a job is placed, its Runner alone keeps it to its budget, and the hub may hear nothing from it for hours. Counting the whole budget at placement is what the hub can guarantee by itself. A month passes its limit only by the last model call of each running job, which a job's budget lets through too.

- **Counting only what is already spent** was ruled out: with 8 slots and jobs of 10 USD, a Runner could start 80 USD of work with a cent left.
- **Stopping running jobs at the limit** was ruled out: it loses work already paid for, and cannot reach a disconnected Runner.

The cost is that jobs with budgets far above what they use wait although money is left. The Usage page says so when jobs wait, and a lower model budget is the remedy.

## The month

The month is a calendar month in UTC, by the hub's clock, as usage reports count it (ADR 0044). A Usage record counts in the month it was recorded. What unfinished jobs have cost since their last record counts in the current month, so a run that crosses into a new month counts there whole when it ends. A budget with no reset would stop regular use until somebody added to it.

## Order

The oldest jobs come first. One that does not fit yet holds back those after it, as cheaper ones could otherwise starve it. One whose budget is above the whole limit can never fit, so it is passed over.

## In the database

- `organizationSettings` holds the limit in a table of the hub's own, apart from Better Auth's `organization`. Placement locks this row. A lock on the `organization` row would hold up every new Batch, whose foreign key locks it.
- The lock is taken in a statement before the one that places. Two Runners that sync at once would otherwise each count the same room, and a lock inside the placing statement would leave it reading the snapshot from before its wait. Without a limit, no lock is taken.
- What the month has cost is summed from its Usage records when a placement or a waiting job needs it, rather than kept as a running total that could disagree with them. The index on `recordedAt` makes that about 2 ms for 10,000 job ends a month and 20 ms for 100,000.

## When to reconsider

Keep a running total once a month reaches many hundreds of thousands of job ends.

# Release scope and limitations

The current implementation runs unattended jobs on provisioned Runners in Batches, a job submitted alone being a Batch of one. A Batch's agent supplies instructions, a model, a JSON Schema output contract, run-time and model-spend limits; each job supplies its input, its input files, or both, and labels. Input files are uploaded first, at most 100 MiB each in one request, and named by digest, so a file many jobs share is uploaded once. A job returns one JSON output, and the files its agent puts in its Workspace's `artifacts` folder. The hub records events, activity, outputs and usage; callers can pause, resume, cancel and delete jobs, and list jobs by status, label, Batch and custom ID. A Batch runs its first jobs, its Canary, before the rest, and pauses itself when its Canary or too many of its jobs fail; callers can pause, resume and cancel it as one. The CLI calls the hub's HTTP API, and `elflodge stack` runs a hub, a Runner and Postgres on one machine with Docker.

The hub runs on Cloudflare Workers with Postgres through Hyperdrive and files in a bucket, or on Node/Docker with Postgres directly and files in a folder or a bucket. Any S3-compatible store serves as the bucket. Each Runner is a separate Node process. The hub assigns jobs to connected Runners that offer their model at their thinking level and report available capacity. A job's journal and Workspace stay on its Runner's host while the job may still run or be resumed. They are removed once it can never be resumed: when it succeeds, when it ended before it started, when its Batch is cancelled, and seven days after it failed or was cancelled.

## Not in this release

- The model is chosen per Batch; a job cannot choose its own.
- Only a succeeded job returns its artifacts, at most 1,000 and 100 MiB in all. A failed or cancelled job's stay in its Workspace on the Runner's host while it can be resumed, and resuming it can deliver them.
- Results are read in the dashboard, or by polling the CLI or the HTTP API. There is no callback.
- Jobs do not move between hosts. A job runs where it was placed, with its journal and Workspace there.
- Events remain in Postgres. Deployments must account for database growth.
- The Docker hub runs as one process; multiple replicas do not coordinate Runner connections.

## Operating constraints

- A Batch's breaker counts every failure a Runner reports alike, including jobs that fail because their host ran out of memory, so a host that keeps running out of memory can pause the Batches whose jobs it runs. Only jobs failed by their Runner's removal are not counted.
- Run one Runner process per data directory and one process per registered Runner identity. Do not clone a registered data directory onto another live host or use overlapping rolling updates. The application does not yet enforce exclusive ownership; duplicates can execute the same job twice.
- Restart recovery assumes an intact journal and Workspace on the same host. Deleting a journal or restoring an older copy can repeat work and model spend. This differs from an ordinary process restart and is not yet detected reliably.
- A job whose Runner stops communicating, or stops reporting it, keeps its recorded status and shows `statusUnknown` after two minutes. Nothing moves or ends it meanwhile: pause and cancel requests for that host wait for it to reconnect, and removing the Runner ends its jobs.
- Restoring the hub's database or failing over to a replica that lost acknowledged writes can lose placement decisions. Run IDs fence ordinary stale reports, but do not provide complete reconciliation after a database rollback. A job can be interrupted or placed again. Do not assume exactly-once external effects.
- The hub prunes a finished job 30 days after it recorded the job's end: it deletes the job's input, Input files, events and artifacts. Where files are in a bucket, it prunes nothing by default. `JOB_DATA_RETENTION_DAYS` changes either, except for the hub `elflodge stack` runs. The job stays, with its output or failure message and its usage, and adding it again still answers with it. Unfinished jobs, paused ones included, keep everything. With a bucket, the hub moves a finished job's input and events there too, once the job can no longer be resumed.
- Deleting a job removes its content at the hub, and asks its Runner to purge local files. Its Input files and artifacts, and its input and events once archived, go at the next hourly sweep, or a later one when thousands are waiting, unless another job uses the same content or it was uploaded in the last seven days. Its Batch, with the agent's instructions and Output contract, stays: a Batch cannot yet be deleted. A silent host cannot confirm that purge. Removing the Runner does not erase files on its host; operators remain responsible for that disk.
- Job commands reach the public internet, but by default not the Runner's host or local and private addresses; a Runner can open ranges or turn the network off. The refusals go by address and assume a Runner on a machine without sensitive services. Model-provider credentials stay in the Runner, outside job sandboxes, and so do the values of Secrets, which jobs on Linux can use in HTTPS headers. This is a single-organization deployment, not a hostile multi-tenant service.
- Per-job memory caps require a suitable Linux user systemd manager. macOS and Docker without that manager have no individual job cap; a Docker memory limit covers the Runner and all its jobs together.
- Linux sandbox support depends on host policy. The Runner's Docker image needs explicit security options, and on Ubuntu 24.04 and later an AppArmor profile installed on the host. A Runner outside Docker is unsupported on Ubuntu 26.04 and later. Follow the [Runner requirements](../apps/runner/README.md#what-a-host-needs); disabling the sandbox changes the trust boundary.

The default Runner concurrency is eight jobs. Historical density measurements describe particular workloads and environments; they are not a capacity guarantee for an arbitrary deployment.

## Development history

Development began privately in October 2026. This repository retains technical development history edited before the initial public release to remove private metadata and internal context. Pre-release discussions remain private. Commit dates describe the original development; signatures on rewritten commits attest to the edited records. Historical intermediate versions are not release candidates.

# Elflodge

Runs many one-off AI agent jobs unattended, each returning an output that meets a declared contract, on the organization's provisioned Runners.

## Language

**Organization**:
The company a deployment serves; it owns every job, member, key and Runner in that deployment.
_Avoid_: tenant

**Member**:
A person in the organization, signed in with a password, with a role there. Better Auth calls the account a user. A signed-in user is a member only while their membership's status is `member`. Removing them from the organization leaves their account and session intact.
_Avoid_: seat

**Invitation**:
A one-use, expiring offer to join the Organization at a particular email address with a particular role. An owner or admin can revoke a pending invitation. Only an owner can revoke an owner invitation.

**API key**:
A named, revocable credential owned by the organization that a service uses to call the hub, limited to the actions it is granted. Each key is an identity of its own, as a service account is elsewhere; the member who created it is recorded but does not act through it.

**Secret**:
A named credential the Organization stores, with the hosts it may be sent to, which a job may use without its agent ever seeing the value.
_Avoid_: API key (which calls the hub), credential (for the stored thing)

**Submitter**:
Who submitted a Batch or a job: the API key it was sent with, or the member whose session sent it. It is recorded as it was at submission, with its name, and stays when the key is revoked or the member leaves. A Batch's submitter created it; each of its jobs has the submitter that added it.
_Avoid_: creator, owner (the member who created a key is the key's creator)

**Job**:
One self-contained piece of agent work: its Batch's agent working on the job's own input and Input files. It succeeds at most once, unattended, possibly over several runs; a caller may pause, resume or cancel it. Its agent works in conversations, pi's records within the job. A running job is a running agent, so a count of running jobs may say agents; jobs in other statuses stay jobs.

**Job status**:
Where a job is in its life: queued, running, paused, succeeded, failed or cancelled. Succeeded, failed and cancelled are final; a paused job, and for seven days a failed or cancelled job that started, can be resumed, unless its Batch was cancelled, and carries on only while its journal holds what the hub has of it. A running job whose Runner restarts stays running: it is recovered from its journal and carries on where it left off; it is not resumed. Where a status has more than one cause, the job's failure says which. Status is the one word for where a piece of work is in its life, so a job and each of its tool calls have one.
_Avoid_: phase

**Control**:
What a caller asks of a job besides submitting and reading it: to pause, resume, cancel or delete it. A pause holds a job whose work is still owed, so a caller's wait stays open; a cancel withdraws it, though a cancelled job that started can still be resumed for seven days unless its Batch was cancelled. One its Runner must carry out waits for it, shown beside the job's status until the Runner confirms it or the job ends first.

**Journal**:
A job's durable record on its Runner, one file per job: the agent's entries and conversation records, which are copied to the hub as the job's events, and pi's own task records, documents and submissions. The job is recovered from it after a restart, and it goes with the job's Workspace. A journal that is missing, or lacks the last event the hub holds, is lost: the job is not carried on from it, but fails.
_Avoid_: checkpoint

**Recovery**:
A running job carrying on from its journal after its Runner stopped and started again: it stays running, completed tool calls are not repeated, a tool call cut off mid-flight gets an interrupted result, and a model call in flight is made again. A job whose journal is lost is not recovered. Not a resume, which is a control a caller gives a stopped job.

**Job end**:
A job reaching a final status. A job resumed after it ended can end again. Each job end writes one Usage record.

**Usage record**:
The small, lasting record of a job end and its usage (labels, Batch, status, Runner, its submitter, tokens, cost, times), kept after the job's content is deleted. It counts what the job used since its previous end, and what that use went to, by model and by tool.
_Avoid_: billing record, receipt

**Spend limit**:
The most the Organization's jobs may cost in a calendar month, in UTC, set by an owner or admin; there is none by default. A job is sent to a Runner only while what it may still cost under its model budget fits, beside what the month has cost and what jobs already sent may still cost. It stops no job already sent.
_Avoid_: Organization budget (a budget is a job's)

**Tool call**:
One call of a tool by a job's agent. A job counts its finished calls by tool name, as its Events record them: a call that ran or may have run counts, a call known not to have run, such as one the Runner refused, does not. A count of calls is not what a provider bills: one web search call can run several queries.

**Batch**:
Jobs that run one agent, added to it over one or more requests, and released, paused and cancelled as one; every job belongs to one, and a job submitted alone is a Batch of one. Its ID, unique in the Organization, is the one given when it was created or one the hub made; creating it again under that ID with the same content returns it, so creating can be retried. Pausing a Batch blocks its jobs rather than pausing them, and cancelling it is final: it takes no new jobs and resumes none.
_Avoid_: group, campaign, members (a member is a person)

**Agent**:
What every job of a Batch runs: its instructions, model, Output contract, limits, Secrets and shared Input files, set when the Batch is created and never changed. A Runner's own instructions and tools complete it.
_Avoid_: template

**Default model**:
The model, and the thinking level if one was set with it, that a Batch takes when it is created without naming a model, set for the Organization by an owner or admin. A Batch keeps what it took when the default changes.
_Avoid_: Runner's model (a Runner has none)

**Instructions**:
What an agent is told on every job, after the Runner's own instructions.
_Avoid_: system prompt

**Input**:
What a job gives its Batch's agent to work on, as text, beside its Input files; a job with Input files of its own may give none.
_Avoid_: prompt, query

**Custom ID**:
The caller's own ID for a job, unique in its Batch. Giving it again with the same content returns the job, so adding can be retried. A Batch has no custom ID: its own ID is the caller's when the caller gives one.
_Avoid_: key, idempotency key (a key is an API key)

**Blocked**:
Kept from being sent to a Runner: a queued job whose Batch is paused, by a caller or by its failure breaker, or that waits for its Batch's Canary, for the Spend limit, for a Secret that was deleted, or for a Runner that offers its model at its thinking level and can give it its Secrets. It stays queued, so the reason is shown beside its status.
_Avoid_: held, paused

**Status unknown**:
Said of a job sent to a Runner and not yet ended or paused whose current status the hub cannot confirm: it has heard nothing of the job for two minutes, from its Runner at all or about this job. The job keeps its recorded status, `queued` before the current run's first report and the last status its Runner confirmed thereafter. The reason is shown beside it, as the job may still be running and carries on once its Runner reports again.
_Avoid_: stranded, unavailable, lost (a lost journal fails its job)

**Label**:
A key and value attached to a job when it is added, or to a Batch for every job it has, such as `customer = acme`, used to find jobs, group them, and attribute their cost.
_Avoid_: tag

**Canary**:
The jobs of a Batch run before the rest are released, so that a flaw every job shares shows after a few jobs: its first jobs, and, after its failure breaker's pause is resumed, the next ones.
_Avoid_: preflight, pilot, trial run

**Failure breaker**:
A Batch's rule that pauses it when its jobs fail: on a failure in its Canary, or when the share of its jobs that failed passes its limit.
_Avoid_: fail-fast

**Input file**:
A file written into a job's workspace before its agent starts, such as a document, data or a script to run, at its path in the `inputs` folder; its content is a Blob uploaded before the job.
_Avoid_: attachment, input data

**Blob**:
Verified, immutable file content, identified by its digest, the SHA-256 of its original bytes, which Input files can share. An Organization may name a Blob in its jobs while it uploaded it in the last seven days or one of its jobs uses it.
_Avoid_: object, upload, content

**Output**:
The value a job's agent submits and its Output contract accepts, which makes the job succeeded: not the agent's messages, the command output in its tool results, or the files it leaves in its Workspace, which can be Artifacts.
_Avoid_: result, answer

**Artifact**:
A file a job's agent leaves for the caller beside its output, at its path in the Workspace's `artifacts` folder; the hub keeps it until the job is pruned, or deleted. Only a succeeded job has artifacts.
_Avoid_: output file, attachment

**Pruning**:
The permanent deletion of a finished job's bulky data, its input, Input files, events and artifacts, as many days after its end as the hub's operator chose, if ever. The job itself stays, with its output or failure message, until somebody deletes it.
_Avoid_: expiry, archiving (the data is gone, not moved), deletion (of the whole job)

**Archive**:
The file in the hub's bucket that holds a job's input and Events once the job has ended and can no longer be resumed. They read as before, until the job is pruned, or deleted.
_Avoid_: backup, log file

**Output contract**:
What a job's output must satisfy before the job counts as succeeded: its Output schema. It governs the output only.
_Avoid_: result contract, output format

**Output schema**:
The JSON Schema in an Output contract that a job's output must match.
_Avoid_: response schema

**Event**:
One item of what a job did: a message, tool call or tool result from the job's agent, or something the Runner records about the job, such as its start, recovery or end; a job's events are kept in order, across its runs, until the job is pruned or deleted.
_Avoid_: log line

**Current activity**:
What a running job is doing at this moment, such as waiting on a model or running a tool, and since when; it is replaced as the job moves on and is not one of its events, nor its status.
_Avoid_: live view

**Stack**:
A hub, its Postgres and a Runner the CLI runs together on one machine.

**Hub**:
The single central service, the control plane, that every caller and runner connects to; it accepts jobs, keeps the record of every job and runner, decides where each job runs (among connected Runners that offer its model at its thinking level and have available capacity), and relays each job's events.
_Avoid_: coordinator

**Runner**:
A process that runs many jobs' agents at once; there can be many, self-hosted on the organization's machines or in the cloud. What other systems call a worker; not a Cloudflare Worker, which the hub may run on, nor a job's agent, which it runs. A restart is a process, such as a Runner or the hub, stopping and starting again; a job is never restarted, reset, replayed or retried.
_Avoid_: executor

**Runner capabilities**:
What jobs on a Runner can do, as the Runner reports it when it connects: its version, its extensions, where its jobs may search the web and whether a search may be billed to an API key. A report of what the Runner runs, not configuration given to it, and not what changes while it runs, such as its Available models.
_Avoid_: setup, runner config

**Available models**:
The models a Runner can run jobs on, each at the thinking levels it has: all those of the providers it is signed in to and of those its operator names. They change as it runs, with a Provider sign-in. A job is sent only to a Runner that offers its model at its level.
_Avoid_: supported models

**Connected**:
Said of a Runner the hub has heard from within the last two minutes: recent traffic from it, not an open socket. The jobs placed on a Runner that is not connected, and not yet ended or paused, go unreported too and show their status unknown.
_Avoid_: online, alive

**Runner protocol**:
The exchange between a Runner and the hub, over the Runner's socket and its HTTP calls: registering, downloading its jobs' Input files and uploading their Artifacts. It is versioned on its own, apart from the API.

**Provider sign-in**:
A Runner's sign-in to a model provider, used in place of the provider's key; a Runner can hold one for each provider. Not a member's sign-in to the hub.
_Avoid_: log in, OAuth token

**Workspace**:
A job's files and the place its commands run, provided by its execution environment and owned by the job's runner; it survives restarts, and is removed once the job can never be resumed, as when it succeeds, its Batch is cancelled or seven days have passed since it ended, or when it is deleted. Not the OS sandbox its commands run in (ADR 0027).
_Avoid_: job directory

**Execution environment**:
Where a job's commands run and its files live, such as an OS sandbox of the job's own on its Runner's host.
_Avoid_: backend

**Run**:
One stretch of a job running on a runner. It begins with one message, the job's input (or a note pointing to its files when it has none) or a resume's note, when the hub places the job there or resumes it, and ends at a decided stop, when the job pauses or ends, or when the hub drops it; a restart of its runner does not end it. Its ID fences what the runner reports, so nothing a past run does touches the next.
_Avoid_: execution, invocation

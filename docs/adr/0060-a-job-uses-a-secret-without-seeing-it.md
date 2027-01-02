# A job uses a Secret without seeing it

Jobs need credentials to open a pull request, install a private package or call a paid API. An agent reads documents and pages nobody vetted, and one of them can talk it into sending what it holds somewhere else. So a job never holds the credential. The Organization stores it as a Secret, with the hosts it may be sent to. A job whose Batch names the Secret finds a placeholder in an environment variable, and the proxy the job already reaches the network through (ADR 0041) puts the value in the placeholder's place on the way out.

## Why it works as it does

- **A Secret is sent in one header**, `authorization` unless it names another. Services repeat other headers in their answers, a request's ID or its origin among them, and a job could read the value there. Within the header the placeholder may stand anywhere, also as the name or the password in Basic sign-in's encoding, as services have forms of their own.
- **A Batch says which variable holds which Secret**, by default the one of its name. The stored name says which credential it is, and the variable is the one a tool reads, so a staging and a production token can each be the `GITHUB_TOKEN` of some Batch. The API takes them as one map, which cannot hold a variable twice.
- **Hosts are exact, over HTTPS only, on any port.** A wildcard would include hosts nobody thought of, and plain HTTP shows the value to everyone on the way. A port is left out, as most services of one host are one operator's, and self-hosted ones often use a port of their own.
- **Any variable and any header may be named.** The sandbox's own variables, such as `PATH`, keep their values, and sandbox-runtime sets `Host` itself, whatever a request says. A list of names to refuse would repeat what sandbox-runtime does and fall behind it.
- **A misplaced placeholder is refused, with the reason.** Passed on, it would come back as a sign-in error that names no cause. Bodies and addresses are not looked into: services show those to others.
- **Jobs with Secrets have a proxy of their own.** sandbox-runtime chooses by host which HTTPS its proxy opens, never by job, and HTTPS it has opened carries no WebSocket or HTTP/2. A second copy of it runs in a worker thread, started for the first job with Secrets, so other jobs' traffic stays closed. The worker has a temp directory of its own, as sandbox-runtime names a socket there for the process's ID alone.
- **The placeholder stays the same** when the job carries on or is resumed on its Runner, as a program may have saved it in the Workspace. It is a keyed hash, so a job cannot work out another's.
- **The Runner keeps values in memory only**, and reads them again when it restarts.
- **The hub encrypts values** with Better Auth's own functions and key, and no call but the Runner's returns them. Names, hosts and headers are stored in clear: whoever can write to the database already controls the hub.

## Who may do what

Owners and admins set and delete Secrets. Every member may name any of them in a Batch, as every member may submit (ADR 0045). An API key needs `secret:use` to create a Batch that names Secrets or to add a job to one, and `secret:set` to change them. A Batch names Secrets by name, so replacing one reaches queued and running jobs, and a Secret deleted and added again serves the Batches that named it.

The hub's every answer to a Runner lists each job's Secrets and when each was set. A run can outlast a credential, as GitHub App tokens live for an hour, and a deleted one should stop serving. So the Runner forgets one that was deleted or set again at once, before it reads the new value, since the old one may no longer go where it did. The variable of a deleted one stays and serves again once a Secret of that name is set. One that is cut off from the hub keeps what it has until it reconnects, so a credential that must stop at once is revoked at its service.

A queued job waits, and says why, while one of its Secrets is missing or no Runner can give it. A Runner cannot without a sandbox, with `RUNNER_NETWORK=none`, outside Linux, where it is untested, or behind an operator's proxy, as sandbox-runtime dials past that for the HTTPS it opens (anthropics/sandbox-runtime#744).

## Considered options

- **The value in the job's environment**, masked in its events. Simple, and every protocol works, but masking catches only the exact text, and nothing stops the job from sending it on.
- **Opening every job's HTTPS in the one proxy.** One copy of sandbox-runtime, but jobs without Secrets would lose WebSocket and HTTP/2.
- **A process of its own for the second copy.** It works alike, at about twice the worker thread's memory, itself about 60 MB, and needs care to end with the Runner.
- **sandbox-runtime's own masked credentials** (`credentials`, with `mode: "mask"`). They fill every header and the body, where a job could publish the value, as in an issue's text, and miss Basic sign-in's encoding. They are also set for the whole proxy, not for each job.
- **Any header, or several.** Fewer settings, but a repeated header shows the job the value.
- **The stored name as the variable.** One name less, but of two credentials for one tool only one could have the variable the tool reads.
- **Naming Secrets by an ID that is never reused**, so that a Batch could not come to use another credential added under an old name. But a Secret deleted by mistake could then not be restored for the Batches that named it, and callers would look up IDs. Only owners, admins and keys they allowed can add one.
- **Permission for each Secret.** sandbox-runtime does not tell its request filter which job a request is from (anthropics/sandbox-runtime#980), so the Runner could not hold jobs to it.

## Consequences

- Services on different ports of one host all get a Secret meant for one of them, if a job sends it there.
- A job can still do with a service whatever the credential allows. Its scope at the service is the limit.
- A service that repeats the credential in its answer shows it to the job, whether as the header it came in or as Basic sign-in's user name.
- A job that obtains another running job's placeholder, on the same Runner, can use it until that job has ended and its Runner let go of it, and again if it is resumed there.
- Databases, SSH, signed requests such as AWS's, query strings, request bodies and WebSocket are not served.
- Replacing `BETTER_AUTH_SECRET` makes stored Secrets unreadable. Jobs that start or are picked up then fail and say so, until it is set again.

## When to reconsider

When sandbox-runtime opens HTTPS per job, or names the job in its filter: one copy then does, and a placeholder can be held to its job. When jobs need a credential HTTPS headers cannot carry.

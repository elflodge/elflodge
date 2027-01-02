# hub

The central service every caller and Runner connects to. It runs on Cloudflare Workers, with Postgres through Hyperdrive, and as a Node process in a Docker image, with Postgres directly. It keeps jobs' files in a bucket or, in Docker, a folder.

On Workers, use the paid plan: the free plan's 10 ms of CPU a request is too little for uploading or downloading larger files. Create the Hyperdrive configuration with caching disabled, `vp exec wrangler hyperdrive create <name> --connection-string="<url>" --caching-disabled` in this folder, and set its ID in `wrangler.jsonc`; turn caching off on an existing one with `vp exec wrangler hyperdrive update <id> --caching-disabled`. By default Hyperdrive caches eligible reads for a minute, serves them up to 15 seconds longer while it refreshes them, and keeps serving them after a write, so the hub could still accept a session that ended or a key that was revoked, or report a job's old status.

## Settings

On Workers, set them in `wrangler.jsonc` and as Wrangler secrets; for `wrangler dev`, copy `.dev.vars.example` to `.dev.vars`. In Docker, set them as environment variables.

- `BETTER_AUTH_SECRET` (required): signs members' sessions. Generate one with `openssl rand -base64 32`.
- `HUB_URL` (required): the hub's public URL, the same setting a Runner dials. Better Auth uses it as its base URL, for its links, its trusted origin and whether session cookies are `Secure`; the hub also refuses a member's request that a form on another site could send unless it comes from this origin. Without either, or a place for files, the hub logs what to set: in Docker it exits, and on Workers it answers 503 to every request that needs them, while `/healthz`, the dashboard's files and the redirect from `/` still answer.
- `DATA_DIR` or `S3_BUCKET` (one required): the folder or the bucket where the hub keeps jobs' files; see [Files](#files).
- `JOB_DATA_RETENTION_DAYS`: how many days after a job ends the hub deletes its input, files and events, at least 8; `0` keeps them. The job stays, with its output, status and cost, until you delete it. By default, 30 when files are in a folder and 0 when they are in a bucket.
- `JOB_DATA_RETENTION_DAYS`: how many days after a job ends the hub deletes its input, files and events, at least 8; `0` keeps them. The job stays, with its output, status and cost, until you delete it. A change also applies to jobs that have already ended. By default, 30 when files are in a folder and 0 when they are in a bucket.
- `CLIENT_IP_HEADER`: the request header carrying the client's IP address, for Better Auth's rate limits: `cf-connecting-ip` on Workers, `x-real-ip` on Railway. Unset, Better Auth reads `x-forwarded-for`, and a request whose address it cannot resolve shares one rate-limit bucket per path.
- `REPORT_INTERVAL_MS`: how often each Runner reports its jobs' new events, usage and activity, in milliseconds; 3000 by default. A job's activity is up to one interval old.
- `TRUSTED_PROXIES`: the proxies in front of the hub, as IPs or CIDRs separated by commas. A forwarded chain is read from the right past these, so a client cannot name its own address; unset, only a chain of one address counts.
- `JOB_RUN_TIMEOUT_SECONDS_DEFAULT` and `JOB_RUN_TIMEOUT_SECONDS_MAX`: the default and maximum timeout for each run, in seconds; 1800 and 86400 by default.
- `JOB_MODEL_BUDGET_USD_DEFAULT` and `JOB_MODEL_BUDGET_USD_MAX`: the default and maximum total model budget for each job, in US dollars; 1 and 10 by default.

The hub refuses a default above its maximum as it refuses a missing required setting. Members and API keys with `job:read` can read the current settings at `GET /jobs/limits`. The API descriptions in `/spec.json` explain how Batch creation, adding jobs and job resume use these limits.

In Docker, also:

- `DATABASE_URL` (required): the hub's database, on Postgres 19.
- `ADMIN_EMAIL` and `ADMIN_PASSWORD`: the owner to create on first start, when no Organization exists; set both or neither. Without them, the hub prints a setup link as it starts, with which you create the owner in the dashboard; each start replaces it with a new one. Once the Organization exists, the hub ignores both.
- `PORT`: where the hub listens; 8787 by default.
- `HOST`: the address the hub listens on; every interface by default.

## Files

The hub keeps Input files and artifacts in a bucket when `S3_BUCKET` names one, and otherwise in the folder `DATA_DIR`.

**A folder**, in Docker only: an absolute path, such as `/data`, on a volume or a disk that outlasts the container. `compose.yaml` and `elflodge stack` set this up. On a platform whose containers lose their disk at each deployment, attach a volume or use a bucket.

**A bucket**, in Docker or on Workers: its name, in any S3-compatible store. The hub then moves a finished job's input and events from the database to the bucket too. Keep the bucket private and give the hub one of its own, without versioning: a store that keeps old versions keeps deleted files. With it, set:

- `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` (required): keys that may read, write and delete the bucket's objects.
- `S3_ENDPOINT`: the store's URL; leave it out for AWS S3.
- `S3_REGION`: required for AWS S3; `auto` by default elsewhere, as R2 takes it.
- `S3_FORCE_PATH_STYLE`: whether the bucket's name goes in the URL's path, `true` by default. Set `false` for a store that takes it only in the host name, such as Railway's.

For Cloudflare R2, create a bucket with `vp exec wrangler r2 bucket create <name>` and, in the dashboard under R2, an API token with Object Read & Write on that bucket alone. The endpoint is `https://<account id>.r2.cloudflarestorage.com`.

Both stores lay files out alike. To move from one to the other, stop the hub, copy everything with a tool such as `rclone`, set the bucket's settings, or for a folder remove them and set `DATA_DIR`, and start it again. To keep in a folder what a bucket kept, also set `JOB_DATA_RETENTION_DAYS=0`.

## Docker

Each release publishes the hub's image as `ghcr.io/elflodge/elflodge-hub`. Run one container per hub: it runs as a single process. Docker checks `/healthz` on `127.0.0.1` at the configured `PORT` (default 8787). The route answers once the hub serves requests. Platforms such as Kubernetes can probe the same path.

If you set `HOST` to listen only on another address, point the image's health check at that container's own address. For example, for an IPv6 loopback bind, use this Compose override:

```yaml
services:
  hub:
    environment:
      HOST: "::1"
    healthcheck:
      test: ["CMD", "/nodejs/bin/node", "healthcheck.ts", "::1"]
```

Publishing a Docker port on a particular host interface does not change where the hub listens inside the container. The standard Compose deployment therefore uses the default check.

To build the image from the repository's root:

```sh
docker build . --target hub --tag elflodge-hub
```

`vp run build` builds the same Node hub into `dist/`, and `vp run start` runs it.

## Scripts

Run with `DATABASE_URL` set to the hub's database.

- `vp run setup`: applies migrations, then, unless the Organization exists, creates it and its owner from `ADMIN_EMAIL` and `ADMIN_PASSWORD`, or, without them, prints a setup link to the hub at `HUB_URL`, with which you create the owner in the dashboard. Run it before deploying; running it again replaces the link. It prints the link only when stdout is a terminal. Some CI runners allocate a terminal and log its output, so set `ADMIN_EMAIL` and `ADMIN_PASSWORD` for CI deploys.
- `vp run reset-password`: sets a new password, `ADMIN_PASSWORD`, for the account with `ADMIN_EMAIL`, including a former member. See [membership and account recovery](../../docs/deploy.md#membership-and-account-recovery).

These start Postgres themselves with Testcontainers:

- `vp run db:types`: regenerates the database types from the migrations.
- `vp run db:draft-auth-migration`: prints the SQL Better Auth still needs, to copy into a migration after a Better Auth upgrade.

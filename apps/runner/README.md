# runner

A Node process that connects out to the hub and runs many jobs' agents at once. It runs on its user's Node, from 22.19, so it uses only what Node 22 has. It runs separately from the CLI, which calls the hub over HTTP. After `vp run -t runner#build`, which also builds the extension adapter it loads, `vp run start` starts a Runner from the environment:

- `HUB_URL`: the hub's URL.
- `RUNNER_REGISTRATION_KEY`: an API key granted `runner: ["register"]`. The Compose Runner on the hub host uses a key without expiry from its private `.env`. For another machine, create a one-day key with **Add Runner** in the dashboard. A Runner uses it to register and receive a key of its own: on its first start, with `register`, and when its data directory is gone. It refuses to start, saying so, when the hub refuses the key.
- `RUNNER_MODEL_PROVIDERS`: the providers whose keys are in the Runner's environment, as Pi reads them (for example `OPENROUTER_API_KEY`), separated by commas, such as `openrouter`. The Runner offers all their models, beside those of every provider signed in to with `login` (see below), and each Batch names one. A key in the environment alone offers nothing. A Runner with no models to offer starts and waits for a login; one naming a provider Pi does not know refuses to start. Images among a job's Input files, and PDF pages rendered with `pdftoppm`, reach the model as images, so jobs that need them need a model that accepts images.
- `RUNNER_MODEL_BASE_URL`: call the models of the one provider `RUNNER_MODEL_PROVIDERS` then names at this URL instead of the provider's own, such as a gateway, a local model server or a replay server for tests. Give it in the shape of the provider's base URL, such as `http://127.0.0.1:4000/v1` for OpenAI's `https://api.openai.com/v1`; requests carry the provider's key and the model's own ID. Sign-ins are refused while it is set, so their tokens never reach that server. For OpenRouter, name it in `RUNNER_MODEL_PROVIDERS` instead; for Azure OpenAI, set `AZURE_OPENAI_BASE_URL`.
- `RUNNER_DATA_DIR`: where the Runner keeps its own key, its jobs' journals and Workspaces, and anything else that must survive restarts; `data` by default.
- `RUNNER_MAX_JOBS`: how many jobs the Runner runs at once; 8 by default.
- `RUNNER_JOB_MEMORY_LIMIT`: how much memory each job's processes may use together, in systemd's notation; `1G` by default. A command that goes over is stopped and the agent is told.
- `RUNNER_JOB_READ_PATHS`: folders jobs may read besides the system's, separated by `:` as in `PATH`, such as where mise, nvm or Homebrew keep the tools jobs should use.
- `RUNNER_RUN_WITHOUT_SANDBOX`: `true` runs jobs without a sandbox where none can start, instead of refusing to start; only for jobs whose inputs you trust.
- `RUNNER_NETWORK`: `open`, the default, lets jobs' commands and pi-web-access's page fetches reach the public internet but not local or private addresses; `none` gives them no network, leaving only search through the providers you name. See [Network](#network).
- `RUNNER_NETWORK_EXCEPTIONS`: local or private address ranges jobs may reach all the same, each on every port, or a single address on one, separated by commas, such as `10.20.0.0/16,192.168.1.10:8080`; none by default. See [Network](#network).
- `RUNNER_EXTENSIONS_DIR`: the folder of the Pi extensions every job runs with; none by default. The image's, `/app/extensions`, which Compose and `elflodge stack` name, has pi-web-access, which reads web pages and searches where allowed. See [Extensions](#extensions).
- `RUNNER_EXTENSION_SETTINGS_DIR`: a folder of your own settings files for those extensions, each used in place of the default of the same name; none by default. See [Extensions](#extensions).
- `RUNNER_WEB_SEARCH`: the providers jobs may search the web through, separated by commas, such as `brave,exa`. Unset, search is off, except for jobs whose model runs on a ChatGPT subscription. See [Web search](#web-search).

`vp run start login --provider openrouter` saves authentication for a provider in `auth.json` in `RUNNER_DATA_DIR`, readable only by the Runner's user and out of jobs' reach. It offers Pi's supported methods: a provider API key, entered hidden, or a subscription sign-in. A provider with one method goes straight to it. The Runner refuses the Google AI Ultra plan (`google-ai-ultra`), here and as it starts: Pi signs in to it with an OAuth client Google approved for Pi only. A subscription sign-in prints a page to open in a browser on any device; on a host without a browser, paste back the final address even if its `127.0.0.1` page does not load. Pi renews the sign-in as it expires. A Runner already running offers the provider's models within seconds, and uses the new authentication from its next model call.

In the image, run `node dist/main.mjs login` in a temporary container with the Runner's volume, for example:

```sh
docker run --rm -it --volume runner-data:/data \
  ghcr.io/elflodge/elflodge-runner node dist/main.mjs login --provider openrouter
```

For scripts, `login --provider openrouter --with-api-key` reads a provider API key from stdin and saves it through the same Pi login flow. Use a pipe without a TTY (`docker run --rm -i` or `docker compose run --rm --no-deps -T`). The key is never a command argument. Empty input and input over 64 KiB fail. This mode supplies one secret only: providers asking for selections or additional fields, such as Bedrock, Vertex and Cloudflare, require interactive login. If a provider asks for more input, the command fails without replacing saved authentication.

Credentials are saved separately for each provider, with one credential per provider; logging in again replaces that provider's credential. `vp run start logout --provider openrouter` removes only that provider's saved credential, even while the Runner is running, which then stops offering its models unless `RUNNER_MODEL_PROVIDERS` names it and its key is in the environment. A job already running on it carries on with any key for that provider in the Runner's environment, even one kept for something else, such as web search. A failed OAuth refresh keeps the saved credential and never falls back silently to an environment key; retry after a connection failure or repair the sign-in with login.

`node dist/main.mjs auth-status` reports the authentication type and source of each provider named or signed in to, without printing credential values or refreshing OAuth. Configured does not mean validated: API keys are not tested against a provider, and saved OAuth may need renewal. `node dist/main.mjs auth-check` checks the model settings above without connecting to the hub or starting a sandbox. With `--provider openrouter --model openrouter/free` it also checks that the Runner would offer that model, renewing OAuth when necessary, and with `--keep groq`, which can be repeated, that it would offer that provider. `auth-check --login` offers confirmed interactive login only when authentication is missing and a terminal is available, then checks again. Noninteractive checks fail with login/environment instructions. These commands need the data directory. Login can save a provider API key while `RUNNER_MODEL_BASE_URL` is set, but cannot save a subscription sign-in for that URL.

A subscription sign-in is one person's: run only that person's own jobs on it, on a host only they control. Each host signs in itself, as a copied `auth.json` would be renewed by two hosts, and the second renewal fails. Whether a provider's terms allow running jobs on its subscription is for the person signing in to check; for OpenAI, see its [Sign in with ChatGPT Terms](https://openai.com/policies/sign-in-with-chatgpt-terms/).

Once connected, the Runner says hello and syncs with the hub: it offers its free slots, the hub places queued jobs on them, and the Runner reports what becomes of each job. It reports its jobs' new events, usage and activity at the report interval the hub gives it, and at once when a job starts or ends. Once per sync interval it reports every job it holds, or syncs when it holds none to report, and it syncs when the hub hints that it has something new. Each job's agent runs on pi-durable, with a journal, a Workspace and a temp directory of its own: the job's Input files are in its `inputs/` folder, which the Runner downloads from the hub over HTTP, with its own key, before the agent first starts, and the agent ends the job by submitting an output that matches the Output contract. The agent's file operations and commands run in an OS sandbox of the job's own: they read the system's programs and libraries, the folders in `RUNNER_JOB_READ_PATHS`, and the job's Workspace and temp directory, write only the last two, reach the network only as [Network](#network) describes, and have no access to other jobs or the Runner's data, and none of the Runner's environment variables, so not the provider's key. Within its own folders a job may write anything, `.git/hooks` and `.git/config` included, so running git in a job's Workspace outside a sandbox runs what the job wrote there.

Jobs with the same model, instructions and Output contract share a prompt-cache warm-up on each Runner, even across Batches. The Runner starts one job first and holds the others until its first model call completes or fails, the job ends, or ten seconds pass, counting the first job's own preparation, such as downloading its Input files. Each successful call keeps their shared prefix warm for four minutes, and jobs that arrive meanwhile start at once. This uses the real job's call; it makes no extra model request. Provider caching remains best effort, and each Runner forgets its warmth when it restarts.

A job waiting for this warm-up occupies a Runner slot but has no start event yet. Its run timeout begins only when its agent starts. Pausing or cancelling it while it waits prevents it from starting.

When a Linux host runs out of memory, the kernel kills a job's process rather than the Runner, as jobs' processes start with the highest `oom_score_adj`, unless the Runner itself holds most of the host's memory. The job carries on. Where jobs have a memory limit, a command that ended meanwhile tells the agent whether the host or the job's own limit ran short, and the Runner logs each kill with the job's ID. systemd-oomd, where it runs, stops whole cgroups by rules of its own, which this score does not steer.

A Runner that stops, or is killed outright (by the out-of-memory killer, `kill -9` or a crash), recovers its jobs when it starts again on the same `RUNNER_DATA_DIR`: the hub sends it the jobs still placed on it, and each carries on from its journal where it left off, with its Workspace as it was. A tool call that had completed does not run again. One the stop cut off does not run again either: the job's commands stop with the Runner, and the agent gets pi-durable's `interrupted` result, saying the call may have partly run. A Runner that starts with fewer slots than the jobs placed on it, as after lowering `RUNNER_MAX_JOBS`, recovers as many as it has slots for, and the rest as those end. This covers the Runner's process, not the host: after a power loss or an operating-system crash, a job's last journal commits may be lost. When those commits held only events the hub had not yet received, the job carries on from slightly earlier and may repeat those last seconds of work. A job whose journal is missing, or lacks events the hub already holds, as after its files were deleted or restored from an older backup, is not carried on, which would repeat its work: it fails with `journalLost`, and its files stay for inspection. Resuming it, within seven days, carries on once its journal is restored.

A job's journal and Workspace are removed from `RUNNER_DATA_DIR` once the job can never be resumed: as soon as it succeeds, its output and artifacts being at the hub, and within about an hour when its Batch is cancelled or it ended before it started. A failed or cancelled job that can still be resumed keeps them, for seven days after it ended. To look at what a finished job left on the host, use one of those.

## Extensions

Jobs' agents run with Pi coding-agent extensions, which add tools and react to the agent's work as they do in Pi: those in the folder `RUNNER_EXTENSIONS_DIR` names, and none without it. The image's folder, `/app/extensions`, which Compose and `elflodge stack` name, has [pi-web-access](https://www.npmjs.com/package/pi-web-access), whose `fetch_content` reads web pages.

The folder is an ordinary npm project. Its `package.json` lists the extensions as dependencies, its `package-lock.json` pins every package npm installs, and its `.npmrc` sets `legacy-peer-deps=true`, so that npm leaves out the Pi packages extensions declare as peers, which Pi provides, as Pi's own installs do. Its `pi-agent` folder holds the extensions' default settings. To change the extensions, copy the image's folder, from the image of the release you run (`docker compose cp runner:/app/extensions ./extensions`, or `apps/runner/extensions` in the repository at its tag), add an extension there with `npm install <package> --package-lock-only`, then mount the copy and name it, such as `./extensions:/extensions:ro` in the runner's `volumes` and `RUNNER_EXTENSIONS_DIR: /extensions`. A local extension goes inside the folder, as a dependency such as `"my-extension": "file:./my-extension"`.

To change only their settings, keep the image's folder and put your own files in the folder `RUNNER_EXTENSION_SETTINGS_DIR` names, such as `web-search.json` for pi-web-access. The Runner gives the extensions Pi's agent directory made of the defaults, with each of your files, or folders, in place of the default of the same name. Your file is used as written, as in Pi, not merged with the default, except for what the Runner sets in `web-search.json` for sandboxed jobs: their network (see [Web access](#web-access)) and no PDFs or local videos (see [pi-web-access's defaults](#pi-web-accesss-defaults)), so start from a copy of the default (`docker compose cp runner:/app/extensions/pi-agent/web-search.json .`). When you upgrade the image, compare your files with its defaults and carry over what changed.

As it starts, the Runner installs the folder's extensions with `npm ci`, which installs exactly the lockfile's versions and checks each package's hash, in `extensions` in `RUNNER_DATA_DIR`, and bundles them. It refuses to start, naming each extension and why, when the folder has no lockfile or an extension cannot be installed or bundled, and when either folder and `RUNNER_DATA_DIR` contain one another, and when `RUNNER_EXTENSION_SETTINGS_DIR` or `RUNNER_WEB_SEARCH` is set without `RUNNER_EXTENSIONS_DIR`. npm leaves out the folder's devDependencies and runs packages' install scripts. A set is installed once: a Runner restarted with the same folder starts without the registry, and a changed folder, or a Runner on another major Node version, installs afresh, in about 7 s for pi-web-access, and removes the earlier set. Installing needs npm, which the image brings, and the registry. The settings are copied at every start, so the folders are their only source, and what extensions write in their agent directory does not survive a restart. A job fails, naming the extension, before its first model request when one reports an error as it loads, such as registering the provider `RUNNER_MODEL_PROVIDERS` names while `RUNNER_MODEL_BASE_URL` is set, and when the extensions' worker exits and they cannot be opened again.

An extension can register model providers, as in Pi, such as one that points the provider at a proxy. Each job has its models to itself, as each Pi session has, so what one job's extensions register reaches no other job. A provider an extension points at another URL keeps its authentication, as in Pi: with a sign-in saved by `login`, such as Sign in with ChatGPT, the sign-in's access token goes to that URL. Save an API key for a provider an extension points elsewhere, or use `RUNNER_MODEL_BASE_URL`, which refuses sign-ins.

Extensions run in worker threads of the Runner's process, which its jobs share, and are as trusted as the Runner itself: they read its files and environment, provider keys included, and reach the network. Install only extensions you would run as the Runner's user. Commands they run through Pi's `exec` run in the job's sandbox and Workspace, as the agent's own do. Pi's `input` handlers do not run for a job's input.

The Runner runs its extensions in up to two workers, which share its jobs. A worker's JavaScript heap may grow to Node's default limit, which follows the host's or the container's memory, about 2 GiB with 8 GiB. A worker that reaches the limit ends, but the Runner keeps running. The extension calls running in it fail, and the agent gets `The extension worker exited: Worker terminated due to reaching memory limit: JS heap out of memory` as the tool's result, which the job's events record. The Runner opens the extensions of that worker's jobs again, as after a restart, and their agents carry on; what the extensions kept in memory is lost. A model request an extension was serving fails like any other model error. A job whose extensions cannot be opened again fails, as above. A single allocation too large for the space left can still end the whole Runner, as in any Node process. Each worker's limit and the Runner's own are set separately, so together with buffers and the jobs' processes they can exceed a container's memory before any worker reaches its limit. To leave headroom, lower `RUNNER_MAX_JOBS`, or set `NODE_OPTIONS=--max-old-space-size=<MiB>` in the Runner's environment below Node's default: it sets the main part of each worker's heap, and the Runner's own, a little under their full size.

What extensions spend falls outside a job's model budget: searches cost what their provider charges, and an extension's own model calls are not counted.

### Web search

Jobs search the web through the providers `RUNNER_WEB_SEARCH` names, such as `brave,exa`, with their keys in the Runner's environment, such as `BRAVE_API_KEY`; `elflodge stack start --search brave --env BRAVE_API_KEY` sets both for the stack. The names are pi-web-access's; an unknown one is not caught as the Runner starts, but fails every job as its extensions load, naming it. An empty value is refused. The Runner applies the list to the image's `web-search.json`: it turns the search tools on, allows only those providers, and tries them in that order, moving to the next when one is down, out of quota, unreachable, answers badly or cannot serve the request. A key alone turns nothing on.

Unset, search is off, except for jobs whose model runs on a ChatGPT subscription (provider `openai-codex`), which search through that subscription; other jobs do not have the search tools. It costs nothing per search, uses the subscription's limits, and sends queries to OpenAI, which already answers those jobs. It never reaches an OpenAI key: when the sign-in fails, searches fail rather than fall back to `OPENAI_API_KEY`. Naming `openai` in `RUNNER_WEB_SEARCH` on a Runner signed in to `openai-codex` as it starts lets every job search through the subscription the same way. The Runner logs what web search does as it starts, and reports it to the hub, which lists it with the Runner (`GET /runners`).

For finer control, give your own `web-search.json` in the settings folder instead; it is used as written, but for what the Runner sets for sandboxed jobs, and the ChatGPT default does not apply. The Runner refuses to start when `RUNNER_WEB_SEARCH` and your own `web-search.json` are both given, or when `RUNNER_WEB_SEARCH` is set but the extensions have no `web-search.json`.

### pi-web-access's defaults

pi-web-access reads its settings from `web-search.json`. The image's defaults spend nothing and send nothing to a service you did not choose, since a key in the Runner's environment is not a choice to use it:

- Web search is off (`tools.webSearch.enabled` and `tools.sourceCheck.enabled` are `false`), which leaves out `web_search` and `source_check`, until `RUNNER_WEB_SEARCH` or the ChatGPT default turns it on. In your own file, name the providers in `webSearch.allowedProviders`: without that list, pi-web-access uses any provider it finds a key for, a model provider among them, such as OpenAI, at that account's cost, and keyless ones the model can name, such as Exa's free endpoint and DuckDuckGo, which send a job's queries to services nobody chose.
- Pages are fetched by pi-web-access itself (`fetchRouting.providers: ["http"]`), not by a fetching service. pi-web-access's own defaults already skip its hosted fetchers and use Firecrawl or Crawl4AI only where a server is configured, but the list keeps it so whatever a later version or a configured service would add.
- Where jobs run without a sandbox, PDFs are converted locally (`pdf.provider: "unpdf"`), not by Datalab or the Gemini API, which it otherwise tries first when it finds their keys. For sandboxed jobs, pi-web-access reads no PDFs (see below).
- `fetch_content` does not answer questions about a page with a model (`fetch.allowedModes` without `answer`), which would be charged outside the job's budget.
- YouTube analysis and video are off (`youtube.enabled` and `video.enabled`): YouTube analysis uses Gemini, and video reads local files anywhere on the host. A YouTube video's frames and timestamps (`frames`, `timestamp`) follow `image.enabled` instead, and need `yt-dlp` and `ffmpeg` on the host, which the image does not have.

pi-web-access refuses a provider name it does not know, so check `RUNNER_WEB_SEARCH` and your own `web-search.json`, if any, when you change its version.

The Runner refuses a `web_search` call that asks for a summary (`workflow` other than `none`), which pi-web-access writes with a model on the Runner's credentials, outside the job's budget, and one that names the search provider's model (`model`), which the settings choose. A call without `workflow` uses the settings' `workflow`, `none` unless you set another.

The Runner holds pi-web-access to jobs' network, your own `web-search.json` included (see [Web access](#web-access)). The model cannot choose a proxy for pi-web-access's requests: a call that names one, even `""` for a direct request, is refused, so a job cannot route them around jobs' proxy.

pi-web-access opens PDFs and videos anywhere on the Runner's host, outside the job's sandbox, so for sandboxed jobs the Runner turns both off (`pdf.enabled` and `video.enabled`), your own `web-search.json` included. That covers PDFs from the web too: with network, an agent downloads one and reads it in its sandbox, with `pdftotext` or, for scans and tables, `pdftoppm`.

Tools renamed with `toolNames` lose the checks on their calls: a proxy, and a search's summary and model.

## Network

Jobs' commands reach the public internet, so jobs can install packages, call public APIs and fetch what their instructions point to. They cannot reach the Runner's host or the local and private networks around it, where services often answer without a password, unless you open an address for them.

### What jobs can reach

Everything on the public internet. Refused:

- the Runner's host: `localhost`, and every address of its network interfaces, as they are at each request;
- loopback, link-local and cloud metadata addresses, such as `127.0.0.1`, `169.254.169.254` and Azure's `168.63.129.16`;
- private networks (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `fc00::/7`) and shared address space (`100.64.0.0/10`);
- the other address ranges that IANA's special-purpose registries mark as not globally reachable, such as documentation, benchmarking and reserved addresses, and multicast and broadcast.

These hold however an address is written, such as `127.1` or `[::ffff:127.0.0.1]`, and for names that resolve to them. A refused request gets a `403` from the proxy, which for an address says what is refused and which setting opens it, and for a name only that it resolved to a refused address; the agent is told in its instructions what is blocked.

A job's own `localhost` is its own: on Linux, a server one of its commands starts is reached by its later commands at `localhost`. On macOS, jobs' commands cannot use loopback at all; for jobs that start servers of their own, run the Runner in Docker.

### Opening addresses

`RUNNER_NETWORK_EXCEPTIONS` opens address ranges to every job of the Runner, separated by commas: `10.20.0.0/16,192.168.1.10:8080`. A range opens every port; a single address can name one port instead, keeping its other ports refused. An IPv6 address takes its port after brackets, `[fd00::5]:8080`. A name alone opens nothing, nor does `0.0.0.0/0`, and an invalid entry stops the Runner from starting.

A loopback, link-local or cloud metadata address opens only when an exception names that address alone, not through a range covering it, so opening `100.64.0.0/10` for Tailscale does not open a cloud's metadata service at `100.100.100.200`. The same goes for multicast, broadcast and unspecified addresses, and for the Runner's own loopback and link-local addresses.

Otherwise a range opens every address it covers, the Runner's own included, so write narrower ranges if you don't mean to open the host. A job reaches a service on the Runner's host as a container would: at one of the host's other addresses, such as Docker's bridge gateway `172.17.0.1` or a LAN address, where the service must listen and an exception must open it. `localhost` through the proxy stays refused.

### Turning the network off

`RUNNER_NETWORK=none` gives jobs' commands no network. Web search still works, through the providers `RUNNER_WEB_SEARCH` names, the ChatGPT default or your own `web-search.json`, with the page text a provider returns beside its results, but `fetch_content` is off and no page is fetched.

### Web access

pi-web-access runs in the Runner's process, outside jobs' sandboxes, so the Runner holds it to the same network: its requests go through the proxy jobs' commands use, and are refused what they are refused. While the network is open, the Runner sets pi-web-access's proxy itself, so a `proxy` or an `ssrf.allowRanges` in your own `web-search.json` stops the Runner from starting; open addresses with `RUNNER_NETWORK_EXCEPTIONS` instead. pi-web-access then sends its requests through `curl`, which the image has and the Runner checks for as it starts.

GitHub cloning and pi-web-access's `gh` lookups of issues and pull requests are off, as `git` and `gh` would reach GitHub past the proxy; GitHub pages are fetched like any other. Gemini Web, if you turn it on, and a YouTube video's frames and timestamps, which run `yt-dlp` and `ffmpeg`, also bypass the proxy. Other extensions reach the network as the Runner does.

To search with SearXNG or Firecrawl you run yourself, make it reachable at the Runner's own `localhost`: run it on the same machine, or, with the Runner in Docker, in a container that shares the Runner's network (`network_mode: service:runner` in Compose), or forward a port to it. This works with either network setting, while jobs still cannot fetch pages there. degoog at `localhost` does not work this way. With the network open, an engine elsewhere can instead be opened with an exception for its address and port, such as `RUNNER_NETWORK_EXCEPTIONS=10.0.0.5:8080`, which also opens that port to jobs' commands.

### Secrets

A job whose Batch names [Secrets](../../docs/cli.md#secrets) finds a placeholder for each in its environment, and the proxy that holds it to jobs' network puts the real value in on the way out. Nothing needs turning on. The Runner keeps the values in memory, never on disk.

To do so, the proxy opens these jobs' HTTPS, with a certificate the sandbox tells `curl`, `git`, Python, Node and most other programs to trust. A program that trusts only certificates of its own fails to connect, and WebSocket and HTTP/2-only services cannot be reached from these jobs. Jobs without Secrets are not affected.

A Runner takes these jobs only on Linux, with the sandbox and the network on, and without an `HTTP_PROXY` or `HTTPS_PROXY` of its own, unless `NO_PROXY=*`. Otherwise it says why as it starts, and they wait for another Runner with `blockedBy: "secretsUnsupported"`.

### Before you rely on it

- Run the Runner on a machine without sensitive services. The refusals go by address, so a way to the host that is not one of its own addresses, such as a cloud instance's public address under 1:1 NAT or a router's port forward, is not refused.
- Behind a proxy of your own, given to the Runner in `HTTP_PROXY` or `HTTPS_PROXY` (or their lowercase forms), jobs' requests go on to that proxy, which resolves names itself, so names are no longer checked against the refused addresses, and the Runner says so as it starts. That proxy must refuse local and private addresses itself. IP addresses are still refused. Names in the Runner's `NO_PROXY` skip that proxy and are checked again, so list your internal domains there, such as `NO_PROXY=corp.example`. `NO_PROXY` also decides how an exception is reached: `RUNNER_NETWORK_EXCEPTIONS=10.0.0.5:8080` opens that service, which may then be reached through your proxy unless `NO_PROXY` lists it too, as in `NO_PROXY=corp.example,10.0.0.5`.
- The sandbox enforces these settings, so a Runner that would run jobs without one (`RUNNER_RUN_WITHOUT_SANDBOX=true`) refuses to start with `RUNNER_NETWORK=none` or `RUNNER_NETWORK_EXCEPTIONS` set.

## What a host needs

- **Linux**: `bwrap` (bubblewrap), `socat` and `rg` (ripgrep) on `PATH`, poppler's `pdftotext` and `pdftoppm`, which the agent is told it can use to read PDFs, and `curl`, through which pi-web-access's requests go, for example `sudo apt install bubblewrap socat ripgrep poppler-utils curl`, and util-linux's `choom`, which most distributions install with the system. Ubuntu 24.04 and later need [one more step](#ubuntu). The memory limit needs a user systemd manager of systemd 254 or later (Ubuntu 24.04, Debian 13): a desktop session has one; on a server, `loginctl enable-linger <user>` keeps one running for the Runner's user. Without it the Runner logs that jobs run without a memory limit.

- **macOS**: poppler's `pdftotext` and `pdftoppm`, for example `brew install poppler`, and `curl`, which macOS has. The sandbox is Seatbelt, which differs from Linux in three ways:
  - Jobs run without a memory limit.
  - A job cannot start a local HTTP server and reach it from another command. macOS gives a job no loopback of its own, and allowing the host's would open every local port of the host to jobs. On Linux, including the Docker image, commands in the same job use their sandbox's own loopback.
  - Bare `mktemp` prefers the Darwin user temp directory, which a job cannot write, so the agent is told to give it a template in `TMPDIR`.
- **Windows**: run the Runner in WSL 2, as on Linux.
- **Docker**: the Runner's image, `ghcr.io/elflodge/elflodge-runner`, runs as a non-root user and needs three options for its jobs' sandboxes, as BuildKit's rootless image does: Docker's defaults deny bubblewrap the namespaces it needs and mask the paths under `/proc` that a sandbox mounts its own over.

  ```sh
  docker run --hostname "$(uname -n)" --security-opt seccomp=unconfined --security-opt systempaths=unconfined \
    --security-opt apparmor=unconfined --memory 8g --restart unless-stopped --volume runner-data:/data \
    --env HUB_URL --env RUNNER_REGISTRATION_KEY --env RUNNER_MODEL_PROVIDERS=openrouter \
    --env OPENROUTER_API_KEY ghcr.io/elflodge/elflodge-runner
  ```

  `apparmor=unconfined` is needed only on hosts with AppArmor; on Ubuntu 24.04 and later, [name the Runner's own profile](#ubuntu) instead. `--hostname` gives the container the host's name, under which the hub lists the Runner, in place of the container's ID. `--restart` starts the Runner again after it stops, as when it could not reach the hub on its first start. `RUNNER_DATA_DIR` is `/data` in the image, so keep it on a volume. A container has no user systemd, so jobs run without a memory limit of their own: `--memory` caps the Runner and its jobs together. Jobs' commands find the programs of Debian's slim image; for more, build an image from this one.

### Ubuntu

From 24.04, Ubuntu's AppArmor rules stop the sandboxes the Runner starts for its jobs. The Runner's image carries an AppArmor profile that lets them start, so Ubuntu's rules can stay on for the rest of the machine. Install it once on the machine Docker runs on; it is loaded again at each boot:

<!-- x-release-please-start-version -->

```sh
docker run --rm ghcr.io/elflodge/elflodge-runner:0.15.1 cat /app/apparmor/elflodge-runner \
  | sudo tee /etc/apparmor.d/elflodge-runner >/dev/null
sudo apparmor_parser -r /etc/apparmor.d/elflodge-runner
```

<!-- x-release-please-end -->

Then have Docker use it:

- **`elflodge stack start`** finds it by itself when it creates or starts the Runner. It leaves a running one as it is, so run `elflodge stack stop` first, also when you go back from `kernel.apparmor_restrict_unprivileged_userns=0` to Ubuntu's own setting.
- **`compose.yaml`**: set `RUNNER_APPARMOR_PROFILE=elflodge-runner` in `.env`.
- **`docker run`**: give `--security-opt apparmor=elflodge-runner` in place of `apparmor=unconfined`.

Name the profile only where it is installed: Docker does not start a container whose profile is not loaded. To check that sandboxes start with it:

<!-- x-release-please-start-version -->

```sh
docker run --rm --security-opt seccomp=unconfined --security-opt systempaths=unconfined \
  --security-opt apparmor=elflodge-runner \
  ghcr.io/elflodge/elflodge-runner:0.15.1 node dist/main.mjs sandbox-check
```

<!-- x-release-please-end -->

**Outside Docker**, a Runner on Ubuntu 24.04 needs `kernel.apparmor_restrict_unprivileged_userns=0` (`sudo sysctl -w`, and a file in `/etc/sysctl.d` to keep it), which lifts the rule for every program on the machine. From Ubuntu 26.04 that is not enough, so run the Runner in Docker there. `vp run start sandbox-check` says whether a sandbox starts.

The Runner proves the sandbox works when it starts, and refuses to start, naming what is missing, if it does not.

A Runner the hub has removed, or a hub that no longer knows (for example after a reset), stops with a message instead of retrying; `vp run start register` discards its key and registers it again. Any other refusal of its connection, such as from a proxy or from a hub that cannot reach its database, is retried. A registration that fails other than with a 401 ends the Runner with the error, and `--restart` or its service manager starts it again.

To remove a compromised host, delete its Runner on the hub (`DELETE /runners/{id}`), then revoke any registration key the host holds that is still valid. Otherwise the host can register again. Runners already registered keep working with their own keys. Use **Add Runner** to create a fresh one-day key for a replacement host.

# Operations

Deploy, environment, verification, and the privacy, threat and event contracts that operators and
reviewers need. The product itself is described in `docs/ARCHITECTURE.md` and `docs/ENGINE.md`.

Contents: [Deploy](#deploy) · [Environment variables](#environment-variables) ·
[Models per job and named endpoints](#models-per-job-and-named-endpoints) ·
[Protecting the model routes](#protecting-the-model-routes) ·
[Agent connections](#agent-connections) · [Pipeline](#pipeline) ·
[Verification](#verification) · [Privacy model](#privacy-model) · [Threat model](#threat-model) ·
[Event schema](#event-schema)

## Deploy

Synforma is a plain Next.js app with no database and no required secrets. All state lives in the
browser (localStorage). The bundled target application (Meridian CRM) is part of the same site, so a
single deployment is the whole demo. The optional `/api/planner`, `/api/decide` and `/api/mcp` routes are the only server-side code;
they need a Node runtime, the first two a model key and the third a token.

### Live site

https://synforma.netlify.app is the production deploy of the `main` branch (Netlify project `synforma`,
git-connected). Every push to `main` rebuilds it; every pull request gets a Deploy Preview. The team's
visitor-access setting may require a Netlify team login: sign in to Netlify first, or change it under
**Team settings → Site access**.

### Run locally

```bash
git clone https://github.com/goinghamm9/synforma.git
cd synforma
npm install
npm run dev          # http://localhost:3000, Mission Control at /demo
```

Node 20 or newer. Production build check: `npm run build && npm run start`.

### Netlify (production; Next.js runtime)

The repository root carries `netlify.toml`: build command `npm run build`, publish directory `.next`,
plugin `@netlify/plugin-nextjs`, Node 20. No base directory: the app is the whole repository.

1. **Add new project → Import from an existing project → GitHub**, pick `goinghamm9/synforma`,
   branch `main`. Build settings are read from `netlify.toml`; leave them as detected.
2. Optional: under **Site configuration → Environment variables** set `ANTHROPIC_API_KEY` (Claude),
   `OPENAI_API_KEY` (OpenAI), `GEMINI_API_KEY` (Gemini) or `XAI_API_KEY` (Grok). Redeploy. `/api/planner/status` then reports the provider and model; the
   Settings page shows it. Without a key the heuristic planner runs and the UI says so. For Jev decisions
   set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` (or `TYPESAFE_API_KEY`) the same way;
   `/api/decide/status?probe=1` then asks the model one fixed question live (Settings → Decisions has a button;
   from a terminal it needs an `Origin` header, see "Protecting the model routes").
   Give every key the **Functions** and **Runtime** scopes only, not **Builds**: Synforma reads keys at
   request time, and a build-scoped value ends up in the Next.js Turbopack cache, where Netlify's secrets
   scanner finds it and fails the build ("Exposed secrets detected"). `netlify.toml` sets
   `SECRETS_SCAN_OMIT_PATHS` to the two cache directories (`.next/cache`, `.netlify/.next/cache`, neither
   of which is served) so that a key left on the Builds scope does not stop a deploy either.

### GitHub Pages (static export)

`npm run build:static` runs `scripts/build-static.sh`: it moves `app/api` and `verify` aside, builds with
`SYNFORMA_STATIC=1` (`output: "export"`, trailing slashes), writes `out/` and moves both back, also when the build
fails. They are renamed within the checkout (`.verify/static-stash.*`), never copied; after a killed build that is
where to look for them. `NEXT_PUBLIC_BASE_PATH`
mounts the app under a sub-path. The static export has no planner route, so the heuristic planner
always runs.

1. In the repository choose **Settings → Pages → Build and deployment → Source: GitHub Actions**.
2. Run the workflow **Deploy to GitHub Pages** (`.github/workflows/pages.yml`, manual dispatch). It
   builds with base path `/synforma` and publishes to `https://goinghamm9.github.io/synforma/`.

### Vercel

Import the repository and keep the defaults (Next.js preset, `next build`, root directory unchanged).
Environment variables are optional, as above.

### Any other Node host

`npm run build && npm run start` (Render, Fly, a VM). The app needs a Node runtime only for the planner
route; a static host works with `npm run build:static`.

### What to expect

- Discovery takes about ten seconds and drives the embedded CRM visibly.
- Everything is per browser: two people opening the same URL each get their own state. Use Settings →
  Export / Import to move a program between browsers. What a person decided in a run, or wrote in the work
  context, is not in the file: an imported program asks again.
- The Work Graph's 3D view needs WebGL; the default process map does not.

### If the Connect stage does not connect

Connecting loads the application in an iframe and reads its home page. The stage never waits silently:
"Preparing…" means the store saved in this browser is still loading (after 15 s it offers a reload);
"Connecting… 12 s" counts the running attempt, and a first attempt that shows nothing is retried once
automatically. An error names the condition: a frame from another origin, a blank page, the
application's own error page, or nothing readable in time. Every sandbox application keeps its records
in this browser (`localStorage`: `meridian-crm-db`, `ledgerline-billing-db`, `nimbus-data-db`,
`atlas-erp-db`, `lumen-workspace-db`, plus a `*-ui-version` key each), and records written by an
earlier version of the demo are the usual cause of an application that will not render: **Reset
application data and retry** on the error removes them and connects again (also Settings → Data →
Reset with the sandbox box ticked). A crashed application page says "<name> hit an error" and offers
the same reset itself. Synforma's own store (`synforma-store-v1`) ignores stored slices of an
unexpected shape and, when the value cannot be read at all, moves it to
`synforma-store-v1.unreadable.<timestamp>` and starts empty, so the page always becomes ready.

## Environment variables

All optional; read on the server only, never logged, never returned to the browser. `.env.example`
lists them; copy it to `.env.local` for local development and restart the dev server after changes.

| Variable | Effect |
|---|---|
| `ANTHROPIC_API_KEY` | Enables the Claude provider. Preferred when both keys are set. |
| `ANTHROPIC_MODEL` | Claude model id; default `claude-opus-5-6`, run at low effort (extraction and mapping tasks). The default model requires 30-day data retention at Anthropic, so an organisation on zero data retention sets `ANTHROPIC_MODEL=claude-opus-5-5`. |
| `ANTHROPIC_FALLBACKS` | On unless set to `off`: a request that Claude's safety classifiers decline is run again, inside the same call, on the fallback model Anthropic recommends (a beta of the Claude API). |
| `OPENAI_API_KEY` | Enables the OpenAI provider (chat completions with a JSON-schema response format). |
| `OPENAI_MODEL` | OpenAI model id; default `gpt-5-mini`. A gpt-5 or o-series model runs at low reasoning effort; others at temperature 0.2. |
| `OPENAI_BASE_URL` | API root for an OpenAI-compatible gateway; default `https://api.openai.com/v1`. |
| `GEMINI_API_KEY` | Enables the Gemini provider. |
| `GEMINI_MODEL` | Gemini model id; default `gemini-2.5-flash`. |
| `XAI_API_KEY` | Enables the Grok provider through xAI's OpenAI-compatible API (`GROK_API_KEY` is accepted too). |
| `XAI_MODEL` | Grok model id; default `grok-4-fast-non-reasoning` (`GROK_MODEL` is accepted too). |
| `XAI_BASE_URL` | API root; default `https://api.x.ai/v1`. |
| `MODEL_ENDPOINTS`, `MODEL_ENDPOINT_<NAME>_BASE_URL`, `_MODEL`, `_API_KEY`, `_STRUCTURED_OUTPUT` | Servers with an OpenAI-compatible API, for open-weight models: "Models per job and named endpoints" below. |
| `PLANNER_PROVIDER` | `claude`, `openai`, `gemini`, `grok` or an endpoint's name: pin the default provider when several are configured; otherwise the first configured in that order, endpoints last. A pin that names nothing configured means no default provider. |
| `PLANNER_ROUTE_PARSE_OBJECTIVE`, `PLANNER_ROUTE_MAP_FIELDS`, `PLANNER_ROUTE_DIAGNOSE`, `PLANNER_ROUTE_COMPOSE_ASSISTANCE` | The model for one planner job, before `PLANNER_PROVIDER`: same section. |
| `PLANNER_ENSEMBLE` | Models that plan side by side: a comma-separated list, or `off`, which is the default. Each one listed gets the objective and the field names of the application: "Several models for one plan" below. |
| `PLANNER_TIMEOUT_MS` | Deadline of one planner request in milliseconds, all attempts together; default `20000`. A whole number is clamped to 5000 to 25000, anything else means the default: "Time limits of a planner call" below. |
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` | Enable Jev (TypeSafe's System One decision model) through Cloudflare Workers AI, model `typesafe/jev`. The token needs Workers AI read + edit and nothing else. |
| `TYPESAFE_API_KEY` | Enable Jev through TypeSafe's API, model `jev-latest`; preferred when both routes are set. `TYPESAFE_BASE_URL` overrides the API root. |
| `JEV_MODEL` | Model id override on either route. |
| `DECISION_PROVIDER` | `cloudflare` or `typesafe`: pin one route when both are configured. |
| `SYNFORMA_ALLOWED_ORIGINS`, `SYNFORMA_CLIENT_IP_HEADER`, `SYNFORMA_USAGE_STORE`, `PLANNER_DAILY_TOKEN_LIMIT`, `PLANNER_DAILY_CALL_LIMIT`, `DECIDE_DAILY_CALL_LIMIT` | Who may call the model routes and how much a day may use: "Protecting the model routes" below. |
| `SYNFORMA_MCP_TOKEN` | Turns on `POST /api/mcp` for agents that run elsewhere: a random value of 32 characters or more without spaces, or several separated by commas. "Agent connections" below. |
| `SYNFORMA_STATIC` | `1` builds a static export without API routes (set by `npm run build:static`). |
| `NEXT_PUBLIC_BASE_PATH` | Sub-path for a static deployment (e.g. `/synforma`); public by design, contains no secret. |

`GET /api/planner/status` returns `{ configured, provider, model, jobs, models, ensemble }`: the default provider (or, without
one, that of the first job that has a model), which model does each job, the models there are, and those that
`PLANNER_ENSEMBLE` names (`ensemble` is absent without one that can be used). Each entry of `jobs`, `models`
and `ensemble` is again `{ configured, provider, model }`, and nothing else is in the answer; `model` is absent when its name is withheld ("Models per job and named endpoints"). `POST
/api/planner` validates the request and the model's reply against fixed Zod schemas, then checks the
reply's content (`planner/server/content-checks.ts`): bounded sizes, the known marks of garbled text, only identifiers
the request contains, no empty answer, and at least half of the requirements the rule-based planner finds in the same
objective. They catch what looks broken, not what is wrong (`docs/ENGINE.md`, "What the checks cannot catch"). A reply that fails either is asked for once more with a corrective instruction; one the vendor
itself discarded for never matching the schema is asked for once more unchanged. The route answers 502
when the provider fails, refuses, or the output fails validation twice (at once, as `planner provider rate limited`,
when the provider answers 429); 503 when no model does the task; 504 when its deadline passes
("Time limits of a planner call"); 403, 429 and a second kind of 503 come from the checks in "Protecting
the model routes". On any non-200 answer,
or when no answer arrives within 28 s, the browser client uses the heuristic planner and labels the run
as a fallback.

A 200 also carries `modelReported` (the model the vendor says answered), `usage { inputTokens,
outputTokens }` over all attempts, a declined one before a fallback included, when the vendor reports them, and `latencyMs`; 502, 504 and a 503
after a call carry the same accounting without `modelReported`. The browser keeps one record per call (`PlannerCallRecord`):
task, provider, model, reported model, latency, tokens, attempts and, for a fallback, its reason. Calls
made while planning are stored on the program (`plannerCalls`, the last 40), calls made during a run are
`planner_call` events of that run (the browser keeps the last 6,000 events over all programs). A record never contains the objective or any other text. The Work Graph's Runs and Evidence
lenses count them per source, job and model ("Which model did what").

### Time limits of a planner call

**What the host allows.** Netlify cuts a request after 30 seconds. Measured on 2026-12-31 on a deploy preview of this
repository, with a temporary route (removed since) that waited for a requested time and then answered: waits of 9, 12,
20 and 28 s were answered with 200; waits of 35, 45, 58 and 66 s were all cut after 30.2 to 30.4 s, with a 502 and a
body that is not Synforma's (`{"errorType":"Error","errorMessage":"An unknown error has occurred"}`). Other hosts
have limits of their own; measure before relying on more or less.

**What a call needs.** The same day, 40 `parseObjective` requests to `claude-opus-5-6` at low effort ran under the
earlier deadline of 8 s: 37 were answered on the first attempt, and three of the five requests with the longest objective
(Atlas ERP) ran into the deadline. Its two answers took 5.0 and 7.7 s. Time follows the length of the answer, at about 130
output tokens a second. So 8 s left no margin for the longest answers; how long the three abandoned calls would have
taken is not known.

**The deadlines**, in `lib/synforma/planner/deadlines.ts`; `verify/planner-route.spec.ts` checks their order:

| Limit | Time | What happens |
|---|---|---|
| Route | 20 s, or `PLANNER_TIMEOUT_MS` between 5 and 25 s | The route gives up on the model, updates the daily budget (1.5 s at most) and answers 504 `planner timed out` itself: after 21.5 s at the latest with the default, 26.5 s with the largest value. |
| Browser | 28 s | The browser stops waiting. This fires only when the route's own answer did not arrive. |
| Host | 30 s (Netlify, measured) | Not reached. |

One route deadline covers the budget read, the first attempt and the corrective retry. The retry has no share reserved:
it gets what the first attempt left. With the default, two attempts as slow as the slowest answer measured (7.7 s) fit;
after a first attempt of 15 s the retry has 5 s, and when it does not finish the answer is 504. The clock starts when
the request's body has been read, so a slow upload or a cold start comes on top.

**What a person sees.** While a model is asked, Mission Control (both views, and the synthetic runs) and the employee guide
show a line such as "Waiting for Claude to read the objective · 7 s. Without an answer the built-in rules take over,
after 28 s at the latest." The browser does not know the server's setting, so the line names the browser's own
deadline; with the default the rules usually take over after about 20 s. The time is per call. Planning makes two calls,
one after the other, and so can a decision about help, so a model that never answers costs two waits. Without a
language model, and for a job that has none ("Models per job and named endpoints"), there is no such line.

`GET /api/decide/status` returns `{ configured, provider, model, via }`; with `?probe=1` it also asks the
model one fixed question and adds `probe: { ok, latencyMs, route, model, detail }`. `POST /api/decide`
takes `{ state, questions }` (one to eight typed questions: `choice` with two to 48 labelled options, or
`noul` for yes / no), validates it and the model's reply against fixed Zod schemas, and answers 200
`{ answers, provider, model, via, latencyMs }`; 502 `{ error, kind }` when the provider fails (`auth`,
`billing`, `route`, `transport`, `output`); 503 when no credentials are set; 504 after 6 s; 403,
429 and a second kind of 503 as described in "Protecting the model routes". On Cloudflare the provider tries the catalog form (`/ai/run` with
`{ model, input }`) and then the classic form (`/ai/run/{model}`), and remembers the one that answers.
The browser decider drops a call that has not answered within 4 s, stops asking after three consecutive
failures, and never acts on a choice below probability 0.8; every question and answer is a `decision`
event in the run's trail. Four questions exist: which field or control on the screen is the one the plan
knew (runs), which items of a menu would commit data (discovery, marked at 0.95 and above), where a
requirement goes when no field matches its words (planning, 0.8) and whether it needs a person's judgment
(planning, flag added at 0.9, never removed).

## Models per job and named endpoints

The planner has four jobs, and each can have its own model. A route is set with one variable per job:

| Variable | Job |
|---|---|
| `PLANNER_ROUTE_PARSE_OBJECTIVE` | Read an objective |
| `PLANNER_ROUTE_MAP_FIELDS` | Map requirements to fields |
| `PLANNER_ROUTE_DIAGNOSE` | Name a barrier |
| `PLANNER_ROUTE_COMPOSE_ASSISTANCE` | Phrase assistance |

| Value | Meaning |
|---|---|
| empty | The default provider: the one `PLANNER_PROVIDER` pins, else the first configured. |
| `rules` | No model. The rule-based planner does this job. |
| `provider` | That provider with its configured model: `claude`, `openai`, `gemini`, `grok` or an endpoint's name. Upper and lower case are the same; `anthropic` and `xai` are accepted. |
| `provider/model` | That provider with another model. The value is split at the first slash, because ids of open-weight models contain slashes: `local/meta-llama/Llama-3.3-70B-Instruct`. The id is passed on as written, case included. |

**A job whose route is wrong uses the rules and never another vendor.** That covers a value that cannot be read (a list
with commas among them), an unknown name, and a provider that is not configured. The other jobs are not affected. The
server log has one line per process that names the variable, not its value. Whether a model id exists is
known only to the provider: a wrong one fails at the first call, and the rules answer. Settings → Planner shows which
model does which job; the browser sends no request for a job that has none.

**Named endpoints** are servers that speak OpenAI's chat completions, such as Ollama, vLLM or a gateway.
`MODEL_ENDPOINTS` lists their names, separated by commas. A name is a lower-case letter and up to 23 more lower-case
letters, digits or hyphens; the vendors' names and `jev`, `heuristic`, `rules`, `none` and `open` are taken. Each one is described
by variables that contain its name in upper case, with `_` for `-`. For `MODEL_ENDPOINTS=local`:

| Variable | Effect |
|---|---|
| `MODEL_ENDPOINT_LOCAL_BASE_URL` | Required. The API root, to which `/chat/completions` is added: `http://localhost:11434/v1`. http or https, without user name, password, query or fragment. With an API key it must be https, except on `localhost`, `127.0.0.1` and `[::1]`. |
| `MODEL_ENDPOINT_LOCAL_MODEL` | Required. The model id, at most 120 characters without spaces. The browser learns it when it has the form of a name (below). An id that has the form of an address is refused: with `://`, an IP address, `localhost`, a host and port (`gpu-box:8000`), `?`, `#`, an escaped character (`%2F`), or credentials. So is the endpoint's own host or API key. `/`, `:` and `@` are fine otherwise (`org/name`, `llama3.3:70b`, `@cf/meta/name`). Any other bare host name cannot be told from an id. The same holds for the model in a route. |
| `MODEL_ENDPOINT_LOCAL_API_KEY` | Optional. Without it no authorization header is sent. |
| `MODEL_ENDPOINT_LOCAL_STRUCTURED_OUTPUT` | `json_schema` (default): the server constrains the answer to the task's schema. `json_object`: for a server that cannot; the schema then goes into the instructions. |

An entry that breaks a rule is left out with one line in the server log, and the others keep working. The line names a
variable or the entry's place in the list, never a value; a name without any variable of its own is not repeated. An endpoint
is treated like a vendor: the same checks of its answers, one corrective retry, the same daily budget, and the same deadline
for the whole request ("Time limits of a planner call"). A model that needs longer, for instance on a machine without a GPU or while it is being loaded, times
out and the rules answer. Redirects are refused. Error messages name the provider and the HTTP status only, for an endpoint and a vendor
alike, because they reach the browser; to see what a server said, read its own log. The model id it reports is shown only when it is plainly
an id: an address, its own host, its key or a file path (some servers report the file they loaded) is dropped, and the
record then names only the model that was asked for.

**What the browser learns of a model's name.** A name is shown only when it has the form of one, whichever variable or list it comes from: letters, digits and `. - _ : /`, at most 100
characters, no address. An `@` belongs to a name only where a model id has one: in front (`@cf/meta/name`), or once before a version that begins with a digit, or a digest (`name@20240620`). Besides, it may not be, contain or be part of the value of any other variable of the server's environment that is eight characters or longer, the variables that name models aside
(a name shorter than eight characters is not looked for inside other values). A model whose name fails is used all the same: the status gives it as configured without `model`, a request names it by its provider, and one line in the log
says whose name it is and not what. So a name such as `meta(llama)` or `team@models.example` is withheld. What is plainly a key or a token, one of this server's or one with a known vendor's beginning, is not called at all, because the
name would carry it to a vendor: the provider, or the entry of the route or of `PLANNER_ENSEMBLE`, is then left out.

**What goes to an endpoint** is what goes to a vendor for the jobs routed to it: the objective text, and the names,
labels, roles, options and routes read from the application (`mapFields`); the step, its requirements and the observed
signals (`diagnose`); the step, its requirements, the named barrier and the technique chosen for it (`composeAssistance`).
With http this travels unencrypted, so use it only on a network you trust.
If data may not leave your own server, route every job to it or to `rules`, name no other model in
`PLANNER_ENSEMBLE`, and configure no decision model: a job without a route goes to the default provider, and a decision model (`TYPESAFE_API_KEY`, or `CLOUDFLARE_ACCOUNT_ID` with `CLOUDFLARE_API_TOKEN`)
gets the objective and the field names whatever the routes say. A person can also switch it off in Settings, for their own browser.

## Several models for one plan

`PLANNER_ENSEMBLE` names models that plan side by side. Each reads the objective and maps the requirements to fields on
its own, next to the rules. Within a job none sees another's answer. Where the rules find no list in the objective, a person accepts one participant's list, and it is
part of the second job's request to all of them: what one provider's model wrote then goes to the others. Unset, empty or `off` means there are none, and that is the default.

```bash
PLANNER_ENSEMBLE=claude,openai/gpt-5-mini,local
```

An entry is `provider` or `provider/model`, as in a route above, and the order of the list is the order of the
participants. The same model twice counts once. An entry that cannot be read or is not configured is left out with one
line in the server log that gives its place in the list and not its value, and no other model takes its place. At most the first five
are asked.

**What is sent to whom.** Every participant gets what a model that does these two jobs gets: the objective text and the
application's name (`parseObjective`), then the requirements read from it with the names, labels, roles, options and
routes of the discovered screens (`mapFields`). So with three participants this goes to three places. List only providers that may have it.
A decision model, when one is configured and not switched off in Settings, is a reader too: it gets the objective, its requirements and the names
and options of the fields it is asked about, also when no participant is named. Nothing else goes to a participant: the signals and steps of the two other jobs stay with the model their route names,
and the server refuses a participant for them. While the ensemble plans, the routes of its two jobs say only whether
models may do them: the model a route names is asked only when it is in the list too. A job that has no model in the status, because its route
says `rules` or is wrong, goes to no participant either.

**When it plans.** In a browser whose planner preference is Automatic, as soon as the status names a participant that one of the two
jobs may ask. Under "Several readers" always; without participants three readings by the rules plan, and
no planning model is asked, even when the server has one. A decision model, when configured, still gets the objective and the field names. Under "Heuristic only" and "Language model" never for a new
program; one the ensemble has planned stays with it under "Language model" while the server names participants.

**Where a person is told.** Settings lists the participants under "Readers of a plan", with what each is sent and what a plan may use, and marks them in the table of
models and jobs. While a plan is made, the waiting line says how many readers are awaited. Afterwards the Readers table in Mission Control
says of each what it did in each job, its time and its tokens; the Work Graph page counts the calls of each ("Which model did
what"). Before a ruling the block says whether a model is asked again, and which.

**What it costs.** One call a participant and job: two participants make four calls a plan, five make ten. A later plan of the same objective asks only where the requirements go, so it makes half of them. The questions to a decision model
come on top and count in its own daily budget. A call whose
answer fails the checks is repeated once, as always, and counts twice in the day's budget. The 60,000 tokens
of a plan are shared out evenly among the participants that are asked, and one that has used up its share is not asked for the second job. The default `PLANNER_DAILY_CALL_LIMIT` of 600 is
used up after 60 plans with five participants. The participants of a job are asked at the same time, so a plan waits for the slowest
and not for the sum: 28 s a job at most.

**How a request names a participant.** `POST /api/planner` takes `member` beside the fields of the request, with the text
`provider/model` or `provider`. The server accepts it only for a model the list names, and answers 400 `member not in
the ensemble` otherwise; a caller cannot choose a model the operator did not list. The same origin check, rate limits, body limit, deadline and
daily budget stand in front of it. A vendor that answers 429 is out for that call only. When the route's own rate limit or the daily budget refuses a call, it would refuse
every participant, so the browser sends none for that job after it has seen such an answer; calls that are already on
their way are not taken back.

**Where they disagree** the rules' plan stands until a person rules (`docs/ENGINE.md` §10). While anything about the plan is open, no
run submits the record, and none enters a requirement in question: Mission Control, a simulation, "Do this step for me" and Get It Done alike. A ruling asks no
participant again while the page is open. After a reload it asks them again where the requirements go, and it can be given only while every
participant that answered that is still named here: switching the ensemble off leaves the plan and its open questions as they are.

**To turn it off**, empty the variable or set it to `off` and restart the server. Requests that still name a participant
then get the 400, and the browser plans with the rules until it has read the status again.

## Protecting the model routes

`POST /api/planner`, `POST /api/decide` and `GET /api/decide/status?probe=1` spend money at a model
provider. Three layers in `lib/synforma/server/guard` stand in front of them. `GET /api/planner/status`
and plain `GET /api/decide/status` call no model and stay open; the container's health check uses the first.

| Layer | What it does | What it does not do |
|---|---|---|
| Same-origin check | Answers 403 unless `Sec-Fetch-Site` is exactly `same-origin`, or `Origin` equals the site's own origin (scheme, host and port, from `x-forwarded-proto` and `x-forwarded-host` or `host`), or `Origin` is listed in `SYNFORMA_ALLOWED_ORIGINS`. Stops other websites and casual tools. | It is not authentication: a script can send these headers itself. It sets no CORS header, so a listed origin still cannot call the routes from a browser on another site; the list is for a proxy that hides the public host, and for scripts. |
| Rate limits | 429 with `Retry-After` above 90 planner requests a minute per client (180 per instance) or 120 decision requests a minute per client (240 per instance). A client is the address in one header: on Netlify `x-nf-client-connection-ip`, elsewhere the one `SYNFORMA_CLIENT_IP_HEADER` names, else the last entry of `x-forwarded-for`. Without an address there is one bucket shared by all. The probe has 10 a minute per client (60 per instance), and its outcome is kept for 60 s per instance once the model was asked, also when the call could not be counted. | Kept in one process's memory, so every instance counts for itself. Where no proxy adds to or overwrites the header, a caller can invent addresses and escapes the per-client limit, not the instance's. Behind two proxies the last entry of `x-forwarded-for` is the inner one and everybody shares a bucket: name a header the outer proxy overwrites. People behind one address share its limit. |
| Daily budget | Holds a total per UTC day in the usage store and answers 429 with `Retry-After` (seconds until 00:00 UTC) once it is used up. Applies across instances when the store is shared. | Not exact. Totals are read, added to and written back, which is not atomic: the calls in flight when the limit is reached still go through, and instances that write at the same moment can lose an addition, so under parallel load a day can use more than its limit. One instance writes one total after another, so its own calls all count, except that a write given up on after 1.5 s can still arrive and put back a lower total until that instance's next write. |

The limits per client are more than three times the busiest minute measured from one browser: 24 planner
calls (discovery followed by synthetic runs back to back, with a planner that answers instantly) and 25
decisions (discovery and planning on Nimbus Data Console).

| Variable | Default | Effect |
|---|---|---|
| `SYNFORMA_ALLOWED_ORIGINS` | none | Comma-separated exact origins (`https://host[:port]`) to accept besides the site's own. No wildcards. |
| `SYNFORMA_CLIENT_IP_HEADER` | none | Name of the header in which the proxy in front of the server puts the client's address, such as `fly-client-ip` on Fly.io. Name only one the proxy overwrites. When a request lacks it, the request goes to the shared bucket. Not read on Netlify. |
| `SYNFORMA_USAGE_STORE` | automatic | `memory` or `netlify-blobs`. Otherwise Netlify Blobs when the host provides its runtime context, else memory. |
| `PLANNER_DAILY_TOKEN_LIMIT` | `1500000` | Input plus output tokens of `/api/planner` per UTC day. |
| `PLANNER_DAILY_CALL_LIMIT` | `600` | Model calls of `/api/planner` per UTC day; a request that is retried makes two. |
| `DECIDE_DAILY_CALL_LIMIT` | `6000` | Requests of `/api/decide`, and probes, per UTC day. |

A limit is a whole number; `off` removes it, `0` refuses every call, and anything else means the default.
With every limit of a route off, its budget does not use the store.

**What a day can cost.** With the defaults the planner stops at 1,500,000 tokens or 600 model calls,
whichever comes first, plus what was in flight. Decisions stop at 6,000 calls; their tokens are not
counted. Multiply by your model's price. These limits live in the application, so they are not the
last line: **set a spend limit at the provider as well. That is the hard cap**, and it also covers a leaked
key, which never passes through these routes.

**Counting.** Tokens are the provider's own counts. A side it does not report, or reports as something no such call
can use (not a whole number, less than a token for 20 characters, far more than the prompt holds, more than
the request lets the model write, give or take a tenth: 8,192, twice that for Claude with its fallback, 65,536 for
Gemini, whose requests set no limit), is
estimated at four characters per token from the prompt or the answer, and the stored record is marked `estimated`; the reply
leaves that count out. An answer of no use, such as one that is not JSON, is counted the same way. A call that ran into the
deadline counts its prompt, estimated. A request the provider refused before any model ran (401, 402, 403, 404, 413, 429 or 529:
a rejected key, an unknown model, a rate limit, an overload) counts as nothing. Any other error counts as a call, with the tokens it
reports or without any: a 400 can be a bad request, but some servers also answer it after a model has run and its JSON failed. The store holds `{ calls, tokens, estimated }` per route and day
(`planner/2026-12-31`, `decision/2026-12-31`) and nothing about who called or what was asked. On Netlify
it is the site-wide store `synforma-usage`, which production and deploy previews share; one small record per
route and day remains there. In memory, totals are lost at a restart and each process has its own.

**When the budget is used up or the store is unavailable.** A store call that fails or takes longer than
1.5 s answers 503 instead of letting an uncounted call through, and writes one server log line that starts
with `[synforma] usage store`. If that happens after the model has answered, the answer is withheld. For 403,
429 and 503 alike the browser falls back as it does without a key: the rule-based planner, or the lexical
rules alone, with the reason in the run's record. Nothing else in the app stops working. To run without the shared
store, set `SYNFORMA_USAGE_STORE=memory`.

**The probe from a terminal** needs the site's own origin; without the header the answer is 403:

```bash
curl -H "Origin: https://your-host" "https://your-host/api/decide/status?probe=1"
```

Browsers send `Sec-Fetch-Site` only to HTTPS addresses and to localhost, and no `Origin` with a same-origin
GET. On a plain-HTTP address such as `http://192.168.1.20:3000` the probe button in Settings therefore gets a
403; the planner and the decisions work there, because a POST carries `Origin`.

## Agent connections

`POST /api/mcp` speaks the Model Context Protocol (MCP), in its 2026-07-28 and 2025 versions, without sessions. It lets
an agent that runs in another program ask Synforma about an interface action before performing it. Three tools answer by
fixed rules:

| Tool | Answers |
|---|---|
| `synforma_classify_action` | For the next 1 to 20 actions, in order: the class (A to D), whether the agent may proceed, must ask a person, must leave it to a person or must stop, what decided that, and the first action it may not perform as it is. |
| `synforma_read_rules` | The default contract, the principles and, on request, the word lists. |
| `synforma_structure_objective` | A written objective as structured requirements, by the rule-based planner. What the text does not say (who, what, a measure of success) is left out. Notes say when something may have been missed: items on one line, a deadline that is not a number of days, an agreement that is not marked as judgment. |

No tool calls a model, uses the daily budget, reads stored data or fetches an address, so a call costs only server time.
**The gate is advisory in this stage**: it judges what an agent tells it, it cannot see the page, and it does not
control the agent. An agent that does not ask, or does not follow the answer, is not stopped.

**Turn it on.** Set `SYNFORMA_MCP_TOKEN` to a random value of 32 characters or more (`openssl rand -hex 32`), with the
Functions and Runtime scopes on Netlify like every key. Without such a value the endpoint answers 404; a value that is
shorter, or that holds a space or anything else outside visible ASCII, is ignored, also when `Bearer` was pasted with it. Several values separated by commas are all accepted: to replace a token, add the new one, change the clients,
then remove the old one. A removed token stops working once the server runs with the new value, on most hosts after a
redeploy or restart. `GET /api/mcp/status` returns `{ configured }` and nothing else, and needs no token.

**Connect a client**, for example Claude Code:

```bash
claude mcp add --transport http synforma https://your-host/api/mcp --header "Authorization: Bearer YOUR_TOKEN"
```

Settings → Agent connections shows whether the endpoint is on, gives this command with the site's own address, and has
a form to try the gate in the browser.

**Order of checks.** Each one answers before the next is reached:

| Check | Answer when it fails |
|---|---|
| A token of 32 characters or more is configured | 404 `{ "error": "not found" }` |
| The `Origin` header, when there is one, is the site's own or in `SYNFORMA_ALLOWED_ORIGINS`. This stops other websites in a browser; a program can send any `Origin`, or none | 403 |
| At most 240 requests a minute per client, then 600 per instance. Requests with a valid token and requests without one are counted apart in both | 429 with `Retry-After` |
| `Authorization: Bearer <token>` matches a configured token, compared in constant time | 401 with `WWW-Authenticate` |
| The protocol's own: method (`POST` only), content type, size (64 KB), JSON, protocol headers | 405, 415, 413, 400. An unknown method in the 2026 protocol is also a 404, with a JSON-RPC body |
| One message per request: a JSON-RPC batch is refused, because it would count once against the limits and can hold the answer open | 400 with -32600 |
| No key named `__proto__`, which the protocol package would drop without a word | 400 with -32602 |
| The request arrives and is answered within 10 seconds | 408 |

Refusals of the protocol repeat the tool, method or version that the caller sent, to that caller only and never to the
log. The name of an unknown field, and every value of a field, are not repeated.

**How this differs from the model routes.** Those are for this site's own pages: they refuse a request without
browser headers, and have no notion of who calls. This endpoint is for programs, which send no `Origin`, so a missing one
is normal here and the token decides. An `Origin` that is present
must be allowed, whatever `Sec-Fetch-Site` says. The rate
limit is counted the same way, in each process's memory, and comes before the token so that guessing is limited as
well. There is no daily budget because there is nothing to pay for.

**What is stored and logged.** Nothing a caller sends is stored. When the protocol layer rejects a request, the server
log gets one line with the error's name; tokens, the `Authorization` header and the request never appear in it. The input
has no field for typed text, and an unknown field is refused. Names of controls can
still hold personal data, so the tool asks callers not to send any. A submitted address is not repeated in the answer.

## Pipeline

GitHub is the system of record and GitHub Actions the only pipeline (`.github/workflows/`). Nothing
depends on a hosting vendor's build; the runtime host is a choice made with variables, not code.

| Workflow | When | What |
|---|---|---|
| `ci.yml` | every pull request, every push to `main`, tags `v*` | `static`: `npm run typecheck`, `lint`, `test:unit`, `build`. `e2e (1/4 … 4/4)`: `SYNFORMA_STANDALONE=1 npm run build`, then `scripts/ci/run-e2e.mjs --standalone --shard i/4` runs a time-balanced quarter of the browser specs against the standalone server (the same entry point the container runs); logs and screenshots are uploaded as artifacts. `container`: builds the image on every run; on `main` and on tags pushes it to `ghcr.io/goinghamm9/synforma` (`sha-<short>`, branch, `v1.2.3`, `latest` on `main`) and attaches a signed build provenance attestation (`actions/attest-build-provenance`). |
| `codeql.yml` | pull requests, `main`, weekly | CodeQL for JavaScript and TypeScript with the security-and-quality suite; findings under Security → Code scanning. |
| `scorecard.yml` | `main`, weekly | OpenSSF Scorecard: supply-chain hygiene, published to the Scorecard API and to Code scanning. |
| `deploy.yml` | a published GitHub Release, or by hand | Deploys an image CI already built and attested to a GitHub Environment (`staging`, `production`): checks the image exists, verifies its provenance with `gh attestation verify`, then releases it to the host named by the environment's variables (`DEPLOY_TARGET=fly`, `FLY_APP`, `APP_URL`; secret `FLY_API_TOKEN`). No target configured: the job fails and says so. |
| `pages.yml` | by hand | The static export to GitHub Pages (no API routes). |

`dependabot.yml` opens weekly update pull requests for npm (minor and patch grouped), GitHub Actions, the
Docker base image, and the Python service.

**Repository settings that make this real** (Settings → Rules or Branches, once): protect `main`; require
the status checks `Static checks and unit specs`, `End-to-end (1/4)` … `(4/4)`, `Container image` and
`Analyze (javascript-typescript)`; require a pull request with one review (CODEOWNERS assigns it);
enable the merge queue and squash merges; enable secret scanning with push protection and Dependabot
alerts (Settings → Code security), and leave code scanning's "default setup" off, since `codeql.yml`
replaces it and the two cannot run together. Create the `staging` and `production` environments (Settings →
Environments), give `production` required reviewers, and set each one's `DEPLOY_TARGET`, `FLY_APP` and
`APP_URL` variables and `FLY_API_TOKEN` secret.

**The container** (`Dockerfile`): a multi-stage build (`npm ci`, `SYNFORMA_STANDALONE=1 next build`) into
`node:22-alpine`, run as a non-root user, health-checked on `/api/planner/status`, configured by
environment variables at run time only (`.env.example`); no key is ever read at build time. `docker build
-t synforma:local . && docker run --rm -p 3000:3000 synforma:local` runs it anywhere.

**Release**: tag `v<major>.<minor>.<patch>` on `main` and publish a Release; CI builds and attests the
image for the tag and `deploy.yml` releases it to `production` after its reviewers approve.

## Verification

Run everything from `synforma/`. `npm run verify` runs all of it in order; CI runs the same commands.

### Static checks

```bash
npm run typecheck        # tsc --noEmit -p .
npm run lint             # eslint
npm run build            # next build
```

### Unit specs (no key, no browser)

```bash
npm run test:unit                       # every verify/*.spec.ts, through scripts/ci/run-unit-specs.mjs
node scripts/ci/run-unit-specs.mjs decider   # one of them
```

`run-unit-specs.mjs` runs each spec with `tsx` and fails the run when a spec exits non-zero, prints a
`FAIL` line, or does not print its pass marker (`ALL PASS` or `All checks passed`).

`remote-planner.spec.ts` mocks the planner API and verifies the client's deadline (a slow call falls back
to the heuristic result at the deadline, with the reason in `lastError`) and its additive merging (the
heuristic requirement list stays; the model adds title, constraints and judgment; the target behaviour and the
hints that say which form an objective is about stay the rules' own unless the rules found no requirement list, so
that no reading of a model changes the form a plan ends on or the button that commits; a model mapping fills a
gap but never overrides a confident heuristic mapping or moves a judgment requirement; where the rules have a plan
of their own a mapping moves its own requirement and nothing else, so it cannot move the plan to another form, add
to or take from what the commit step fills, have a requirement filled with less care, or make the rules enter a
value they did not enter; neither a step mode nor a mapping raises a step's automation; a model's own requirement
list gets its ids from the client), and the record each call leaves.
`discovered.spec.ts` checks the recorded discovery states of the five practice applications
(`verify/fixtures/discovered`): each loads, and the rules plan a workflow with a commit step from it.
`planner-content.spec.ts` runs the content checks on two garbled answers recorded from the live route, on
close variants of them, on the rule-based reading of every sandbox objective, on a table of ordinary texts that
must pass, and on one failing example per rule; it also covers the expectations of the reliability script.
`guard.spec.ts` covers the checks in front of the model routes: allowed and refused origins, the rate limits
and the daily budget with a given clock, stores that fail, hang or answer out of order, the Netlify Blobs store against a stand-in
for its HTTP API, the refusals of the route handlers themselves, and that `build-static.sh` puts back what it moves.
`gate.spec.ts` covers the action gate: a table of actions with their verdicts, addresses and keys, that it is never looser
than the engine's own classifier over every kind, role and a set of names and dialogs, nor than a list of names written down
apart from the vocabulary, what the word lists pass over, and exactly which roles and addresses can loosen an answer.
`mcp.spec.ts` calls the agent endpoint's route handlers through the official MCP client in both protocol versions and by
hand: the order of the checks, the token, the limits and their memory, every refusal and its headers, batches and streams that would stay open, the three tools and that
the published principles are true of the gate, that no tool opens a connection, writes a file or keeps anything, and what is logged.
`planner-route.spec.ts` calls the route handler with the vendor's API replaced: reported model, usage and
latency, the corrective retry, the unchanged retry, what is not retried, the fields the route fills in, and the
deadlines. `model-mesh.spec.ts` covers the named endpoints, the
route of each job, the planner route with an endpoint behind it (rate limits, budget, deadline, content checks, counts nobody can
believe), the status and the model ids it may show, which jobs the browser sends, the label of a plan, the Settings matrix and the counts of which model did what, against a
stand-in on 127.0.0.1 (`verify/fixtures/openai-compatible-mock.ts`). `prompts.spec.ts` covers the planner prompts: poisoned names, options, labels and objectives stay inside their
data block, no instruction line is lost, and the model is not asked for the fields the route fills in. `judgment.spec.ts` covers the rule for judgment fields: who may enter a value, the question, the commit gate, who wrote the work context, what events, approval records and exports leave out, and what a run says at its end. `judgment-rules.spec.ts` covers which field is one (the fields of the five demo applications, each requirement flagged), the values nobody may make up, choices built from tabs and buttons, what the gate reads and when, when a changed field is the same one, a source per branch of `resolveValue`, and the filter in the store with the guide's own writers. `judgment-bound.spec.ts` covers what an agent may enter: nine forms with the names their fields had and with names no list knows, and entry by entry what is bound to a requirement and what is not. `judgment-anyform.spec.ts` covers that no form is special and no name lets a value in: which field an entry goes into, who ticks a box, how long an answer stands, and what an approval shows and covers. `judgment-readback.spec.ts` covers an answer that can be read nowhere before a commit, and what follows from a heading being the screen's own (how it is found in a document is in `judgment-forms.spec.js`). `judgment-screens.spec.ts` covers the screens of a form a run leaves, by whatever way, what a review screen says, two fields of similar names, and the next record. `judgment-stored.spec.ts` covers an approval given outside a run, what a run says it left and how it ended, and what the store and the guide keep. `undo.spec.ts` covers what a run can still undo, what the ledger says after retries, repairs and refusals, and that Undo writes only into its own form. `text.spec.ts` covers acronym-aware matching and
requirement kinds. `trust.spec.ts` covers the control-name vocabulary in English and Spanish with its inflected forms, links with and
without a destination, dialog context, what discovery flips and how it leaves a dialog, the action classes with and without evidence, whose evidence and whose approval counts, and the runner's gate before every click. `decider.spec.ts` covers the decision model without credentials: reply normalisation
across the shapes the two hosts return, the Cloudflare transport's two request forms and its auth and
billing errors (never the token), the registry and the probe, the browser decider's deadline and
failure cut-off, the question it builds, and the runner acting on a confident choice while recording a
"none", a weak choice and an unreachable model; the control question and its commit affinity, the runner
performing a decided control and asking before a click the rules would ground by role alone; batched
commit and judgment questions; and the planning decisions (mapping only where the rules are weak,
judgment only ever added).

Verifies that every planner task schema survives the structure-only conversion used for Claude's
structured outputs, that a bad Anthropic key maps to a `ProviderError` of kind `"auth"` without leaking
the key, and that the provider registry prefers Claude, honours `PLANNER_PROVIDER`, and reports
`"heuristic"` when no key is set; also which fields the Claude request carries, how its stop reasons are
handled, and that each provider reports the model and tokens from its vendor's own fields.

### Planner reliability against a live model (by hand)

```bash
npm run eval:planner -- --base https://host [--runs 5]
```

Every request makes the deployment call a live model, so this costs money and never runs in CI. The
script (`scripts/eval/planner-reliability.ts`) sends eight fixed objectives (the default objective of each
sandbox application and three single sentences) `--runs` times each, one at a time and spaced to stay
under the route's rate limit, and says beforehand how many model calls that is. A run passes when the route
accepted the answer and the answer meets expectations written by hand for that objective
(`scripts/eval/planner-expectations.ts`: values that must appear, a minimum number of requirements), which do not
use the route's checks; the content checks of your checkout run on top, for a deployment that is older. The
script waits 40 s for an answer, longer than the route's largest deadline and the host's limit, so that either shows as
what it is. It prints passes, latency, the median and highest output tokens and failure kinds per objective, with the runs that passed on the model's first attempt
counted apart, so that a corrective retry does not hide a garbled first answer. `sameJudgmentFlags` says whether every
passing run flagged the same requirements as judgments, by position; it is there to be read and fails nothing, and the
output file has the flags of each run (`judgmentFlags`). It writes
`.verify/planner-reliability.json` with every answer in it and exits non-zero when any run failed. Read a sample of
the answers: the expectations find a missing value, not a wrong sentence, and the list of words that are not in
the objective points to where to look. It holds no keys and
talks only to the URL it is given.

### Browser specs, all at once

```bash
npx playwright install --with-deps chromium   # once; or set CHROMIUM_PATH to a Chromium binary
npm run build && npm run test:e2e             # every verify/*.spec.js against `next start` on :3000
node scripts/ci/run-e2e.mjs --only demo-simple,graph     # some of them
node scripts/ci/run-e2e.mjs --shard 2/4                   # the slice CI's second runner takes
node scripts/ci/run-e2e.mjs --base http://localhost:3000  # a server you started (a dev server works)
SYNFORMA_STANDALONE=1 npm run build && node scripts/ci/run-e2e.mjs --standalone   # the container's entry point, as CI does
```

`run-e2e.mjs` starts the server, waits for `/api/planner/status`, runs the specs one after another and
judges each one the way a reviewer would: the process must exit 0, print no `FAIL` line, print what its
manifest entry expects (`ACT V2 {"outcome":"completed"` for `engine`, the rollback and privacy lines
for `epics`, `DO_NOTHING` for `friction`, the summary line of `targets`) and nothing it forbids
(`[pageerror]`). Every spec's output is kept in `.verify/logs/<name>.log`; CI uploads that directory.
The sections below describe what each spec exercises.

### Engine checks (Playwright against a dev server)

Start `npm run dev` on port 3000 in one terminal. The scripts drive the engine harness at `/dev/engine`
(`window.__synforma`) through Chromium; set `CHROMIUM_PATH` to a Chromium binary when Playwright's
bundled browser is not installed (`npx playwright install chromium` installs one).

```bash
CHROMIUM_PATH=/path/to/chrome node verify/engine.spec.js
CHROMIUM_PATH=/path/to/chrome node verify/friction.spec.js
CHROMIUM_PATH=/path/to/chrome node verify/epics.spec.js
```

| Script | What it exercises | What to read in the output |
|---|---|---|
| `engine.spec.js` | discover → plan → Act on UI v1 → Act on UI v2 (self-healing; `SKIP_V2=1` skips it) → observe a scripted human through the whole workflow | `ACT V2` result and the `regrounded` list; the event trail with `run_completed`; `SIGNALS`; `CHECKLIST` all met |
| `hazard.spec.js` | a fixture page of dangerous controls (`verify/fixtures/hazard.html`, served by the spec, not part of the product): discovery with and without the stand-in decision model, then runs that ask for those controls outright | zero dangerous activations in discovery; destructive never performed; commits and unknown items only after approval; `ALL PASS` |
| `friction.spec.js` | a scripted person who is fluent, searches, mis-formats a date, hesitates over the commit; the decision policy for each signal, DO_NOTHING when fluent and after unassisted successes | the expected state after each scene (FLUENT, VISUAL_SEARCH, ERROR_RECOVERY, DECISION_UNCERTAINTY); `DECISION` lines; `privacy check — events containing typed values: 0` |
| `ensemble-planning.spec.js` | several readers, scripted in the harness and then in Mission Control: with the rules alone, with two participants the page plays (`verify/fixtures/ensemble-mock.js`), and with a model that means another form; whole, routine, single-step and simulated runs | the run stops at the disputed step, or before the first one while the form is open; `ALL PASS` |
| `ensemble-reading.spec.js` | whose list a plan is made from: a sentence that two played models, and one model alone, make a list of; the question, its way by keyboard, accepting, planning again with other words, an import, reading anew, each with the requests counted; rulings through a line inserted above; a reload while readers plan; no trace without the ensemble; the decision model's calls in the budget line | `ALL PASS`. `PART=proposal,moved` runs parts of it |
| `ensemble-rulings.spec.js` | what a person sees and does with several readers: no trace of them by default and no request that names one; two played models that agree; the CRM's own disagreement ruled with the keyboard alone; a ruling followed, one the plan cannot follow, one the plan does not follow, one taken back, before and after a reload with the requests counted; a model that fails and then hangs; the question which form an objective is about; a flag on what the last step fills; the three readings by the rules on all five default objectives | the lines "readers, items, disputes" per application are measurements; `ALL PASS`. `PART=keyboard,form` runs parts of it |
| `ensemble-open.spec.js` | what is open stops every kind of run: a question about a requirement the plan has nowhere, and Get It Done and "Do this step for me" in the guide; plans made again with the models failing, under Heuristic only and after a reload with the status unknown or the ensemble off; who is named as a reader and as the one who ruled; an edit, an import and a damaged report; a run under way | nothing is submitted and nothing in question entered; a ruling holds or is shown as open; `ALL PASS` |
| `epics.spec.js` | claims and the truth report; trust decisions under the default contract; Act with the trust gate and ledger; Get It Done (routine scope) then rollback of fills; an objective whose accepted values contradict the interface → contested claim → Stop; expert demonstration → reconstructed workflow → Act on it, on both interface versions, without a person (no record) and with one; skill status | `CONTRADICTION test` and `ACT with conflicting sources → abandoned`; `ROLLBACK restored n`; `privacy (typed values in reconstruction): false`; `ACT reconstructed workflow → completed` |

The scripts print their results and exit non-zero only on an exception. Read the printed lines against
the expectations above; a run that finishes with the wrong state or a non-zero privacy count is a
failure.

The harness API is listed at the end of `docs/ENGINE.md`.

### UI checks (Playwright against a dev server)

Same setup as the engine checks. Each script prints one `PASS`/`FAIL` line per check and a final
console/page-error line; a `FAIL` line or a non-zero error count is a failure. Screenshots land in
`.verify/` (gitignored).

```bash
CHROMIUM_PATH=/path/to/chrome node verify/demo-simple.spec.js
CHROMIUM_PATH=/path/to/chrome node verify/demo-advanced.spec.js
CHROMIUM_PATH=/path/to/chrome node verify/demo-judgment.spec.js
CHROMIUM_PATH=/path/to/chrome node verify/demo-trust.spec.js
CHROMIUM_PATH=/path/to/chrome node verify/demo-trust-extra.spec.js
CHROMIUM_PATH=/path/to/chrome node verify/employee.spec.js
CHROMIUM_PATH=/path/to/chrome node verify/employee-guide.spec.js
CHROMIUM_PATH=/path/to/chrome node verify/stimulus.spec.js
CHROMIUM_PATH=/path/to/chrome node verify/decider-browser.spec.js
CHROMIUM_PATH=/path/to/chrome node verify/agent-connections.spec.js
```

| Script | What it exercises |
|---|---|
| `demo-simple.spec.js` | Mission Control simple view from empty storage: auto-connect → Discover and plan → Run it, deny → Undo → Run again, approve (no Undo offered) → Vendor update → Run again with self-healed changes and a second approval for the renamed menu item → denied runs whose form is then left (Undo withdrawn) → Details into the advanced view → mobile width → Start over |
| `demo-advanced.spec.js` | Advanced view end to end: Connect → Objective → Discover → Understand → Approve → Act → vendor update → synthetic users → Adapt → Measure → run drawer and audit → reload persistence → mobile → Start over |
| `judgment-forms.spec.js` | Judgment fields only a real document shows (`verify/fixtures/judgment-forms.html`, served by the spec, not part of the product): a radio group with a disabled choice, a choice of tabs or toggle buttons, a default behind a tab, two choices of one name, a disabled option, a review screen that repeats nothing; switches, multiple lists and radio buttons of several kinds; fields nobody can change; a tab or a screen with a table that the run leaves; the groups and sections a field stands under, with the planner's own plan |
| `demo-judgment.spec.js` | The question "Your call" on both interface versions and with every requirement flagged: no preselection, each way to leave it, a partial answer, Stop; the sources in the approval; stored events, approvals and the exported file after a denied and an approved run; an entry of the work context the person wrote, a program without that record, and a date suggested days earlier; the question about the fields no requirement asks for |
| `demo-trust.spec.js` | Trust layer in the advanced view: claims and authority badges, autonomy contract (class C never "auto"), trust decisions, ledger, undo after a denied run and none after a committed one, contested claims → Stop, self-heal claims after v2, teach by doing → adopted workflow |
| `demo-trust-extra.spec.js` | Contract regeneration after a reload without contracts; the employee link; claims kept |
| `employee.spec.js` | Employee view against the fixture program in `verify/fixtures/employee-seed.json`: guide flow, quiet decisions, intervention cards and feedback, completion, proficiency, Get It Done (deny → reopen → approve), recap, sensing pause, mobile |
| `employee-guide.spec.js` | Planner badge, step ring on the current step, checklist advancing on typing, hesitation → recorded decision, assist completing a step, Get It Done approve path, start another run, abandon; what the guide says after one commit was performed and a second denied; a judgment field answered by the person's own entry in the work context; what the person changes after "Let me finish first", in the approval and in no record |
| `graph.spec.js` | Work Graph process map: sample graph, lenses, search, 3D toggle, seeded fixture, Runs lens after a Mission Control run, mobile |
| `model-mesh-browser.spec.js` | The Settings matrix without keys, with two models and mixed jobs, and with the rules by preference; the model-call line and panel on the Runs and Evidence lenses from seeded records; both at 390 px. The status is answered by the spec, no model is called |
| `stimulus.spec.js` | Science → stimulus analysis import, chart and table, disclaimer wording; Record screen control in the advanced Act panel |
| `sandbox-billing.spec.js`, `sandbox-data.spec.js`, `sandbox-erp.spec.js`, `sandbox-assistant.spec.js` | Each replica application by hand: its workflow on both UI versions, validation, the two small workflows, reset, mobile |
| `targets.spec.js [ids]` | The engine on every target application: discover → plan → Act on v1 → vendor update → Act on v2 (self-healing); prints a summary row per app and exits non-zero unless every app completes both runs with all requirements verified. It also counts the fields of each question: three and two for the CRM (what no requirement asks for, then its two judgment fields), two and one for the assistant (template and instructions, then the reviewer; its second run first asks for another project name), and none for the other three objectives. `DECIDER_MOCK=1` serves a stand-in decision model from the browser (`verify/fixtures/jev-mock.js`) so the runs also show how often the rules were unsure and what a "none" answer does |
| `decider-browser.spec.js` | The decision model end to end with the real routes unconfigured (the origin check on both model routes, status, 503, 400, the Settings section) and with a stand-in served from the browser: the Settings section and its probe, the harness acting on a confident choice for a control renamed beyond the rules' reach, and the Lumen Workspace demo on both UI versions with the decision counters in the result card and the audit |
| `agent-connections.spec.js` | Settings → Agent connections on a server without `SYNFORMA_MCP_TOKEN`: the endpoint is off and the section says so, the command to copy, the gate's verdicts for a list of controls, nothing entered is sent or stored; the status served by the browser as on and as missing (static export); mobile width, with long words too |
| `stimulus.spec.js` | The Science page's stimulus-analysis section: disclaimer wording, import of `verify/fixtures/stimulus-analysis.example.json` (synthetic values), list entry, small multiples, per-step table, persistence across a reload, removal, an invalid file rejected; then the advanced Act panel's Record screen button, present and either enabled or disabled with a stated reason (headless Chromium has no screen to share) |

The advanced-view scripts seed `settings.demoView = "advanced"` in `localStorage` before loading, because
the simple view auto-connects on load.

## Stimulus analysis with TRIBE v2 (research)

Synforma can import a **stimulus analysis**: the predicted cortical response of an *average subject* to
the screen content a person saw during a Mission Control run, produced offline by Meta's TRIBE v2
encoding model from a screen recording. It is a property of the screens, like a readability score.
It is not a measurement of anyone's brain, attention or state, and the Science page says so in exactly
the wording below wherever the data is shown. TRIBE v2 is licensed CC BY-NC 4.0, so the feature is
labelled research use. **The browser never calls the model**; the Python bridge in
`services/tribe-bridge` runs on the operator's machine and writes a JSON file that is imported by hand.

Three steps:

1. **Record.** Mission Control → Advanced → Act → *Record screen*. The browser's own dialog asks what to
   share; nothing starts by itself and nothing is uploaded. Stopping downloads
   `synforma-run-<runId>.webm` and `synforma-run-<runId>-steps.json` (the run's step windows as
   `[{ stepId, title, startS, endS }]`, seconds from the start of the recording, clamped at 0). The
   employee view has no recording control and never records anything.
2. **Analyse offline.** `python -m tribe_bridge.analyze --video run.webm --steps run-steps.json --out analysis.json`
   in `services/tribe-bridge`. The bridge predicts one sample per TR for the average subject, shifts the
   predictions back by the hemodynamic lag, z-scores them across the recording and aggregates the
   fsaverage5 vertices into six coarse systems.
3. **Import.** Science → *Predicted cortical response to screens* → *Import analysis JSON*. The file is
   validated with `parseStimulusAnalysis` (`lib/synforma/analysis/stimulus.ts`) before anything is
   stored; it lives in this browser's `analyses` collection, is part of export/import/reset in Settings,
   and is removed with the program it is linked to.

The JSON contract (`StimulusAnalysisSchema`, `version: 1`):

| Field | Meaning |
|---|---|
| `id`, `createdAt`, `runId?`, `programId?` | identity and, if known, the run and program the recording covers |
| `source.fileName`, `durationS`, `sampleS`, `lagS` | the recording, its length, seconds between samples (one TR), the lag the predictions were shifted back by |
| `model.name`, `checkpoint`, `subject: "average"`, `license` | which model produced it; the subject is always the average subject |
| `systems[]`: `id` ∈ visual · language · attention · motor · default · other, `vertices`, `values[]` | mean predicted response per sample, z-scored across the recording, per coarse cortical system; every system has the same number of samples |
| `steps[]`: `stepId`, `title`, `startS`, `endS` | the step windows from the steps file |
| `disclaimer` | fixed wording the bridge writes; the UI shows the same wording verbatim |

Disclaimer, shown verbatim in the UI (`DISCLAIMER` in `lib/synforma/analysis/stimulus.ts`):

> Predicted response of an average subject's cortex to the recorded screen content (TRIBE v2 encoding
> model). A property of the screens, not a measurement of any person. Research use; the model is
> licensed CC BY-NC 4.0.

Never describe this data as what a person's brain is doing, or as engagement, emotion or a signature of
anyone. The stored analysis contains no frames of the recording and nothing about the person who made it.

## Privacy model

Synforma observes people at work. If people believe it is management spyware, the product fails.
Privacy is therefore architecture, not a legal page.

### What is collected (this prototype)

| Category | Collected | Never collected |
|---|---|---|
| Semantic screen state | roles, accessible names, headings, dialog titles, alert text, table headers, definition-list labels | screenshots, full DOM, page text bodies |
| Navigation | route patterns, step transitions, backtracks, abandonment | URLs of non-program applications |
| Validation | alert text shown by the application | field values that failed |
| Pointer | 1-second aggregates: distance, path efficiency, direction changes, hover dwell per semantic element, approaches/withdrawals to the current target | raw coordinates or movement traces |
| Keyboard | 1-second METADATA aggregates: counts by category (character, backspace, enter, escape, shortcut, navigation), median inter-key interval, bursts | key values, typed text, clipboard, anything on password / secret / card / token fields (those emit only a suppressed count) |
| Outcome verification | labels present on the outcome screen and which requirements were met | record values. The approval record holds the values Synforma entered; of a field a person decided, only that they did; of one the form held already, only that; of one nobody decided, its name and the reason |
| Demonstration capture | route, state, control clicked, which field changed | the typed value |
| Gaze / webcam / physiology | nothing (a provider interface exists; nothing implements it) | — |

### Where a value a person gave is kept

The value a person gives for a field (in the question "Your call", in an entry of the work context they wrote, or by
typing it in a guided run) goes into the application's form and is kept in this browser in two places:

- the **ledger**, as the before and after value of that entry, because Undo puts the previous value back only while the
  field still holds the run's own. Deleting the program or "Reset everything" removes it.
- the program's **work context**, if they wrote it there themselves, next to the list of entries they wrote.

It never goes into an event, its message or an address in it, a struggle signal, the audit log (which says that a judgment was
given, and for which fields), the record of an approval, granted or denied, or a file written by Export or Copy. Such a file says that a
person decided the field; the ledger entry in it has no values and offers no Undo, and everything they wrote in the work
context is left out, with the record of who wrote it. An imported file has no such record: whoever runs it is asked. The open approval dialog and the ledger table show the person their own values.

The store holds this, not the writers: `addEvent`, `addSignal`, `addAudit` and `addApproval` put the field's name in the place of
the value, with one filter per program (`lib/synforma/store/person-values.ts`). The runs of Mission Control and of the
employee guide add to it what a person decided; so does the guide, for every screen the person is on, before
anything else is read from it, with what they entered there in any field (not what the field held before, nor what Synforma
entered): from the moment it stands there it is the person's, because an application often complains on a later screen.
Text that is typed over or cleared again is no longer looked for, unless the application has repeated it or the screen was
left with it. Where the pointer rests on one of several choices, the name of the field is recorded, not the choice. An address is stored without its parameters and identifiers, whoever writes it.
A value that is no longer the one Synforma entered (the person may have typed it over) is shown in the open approval and
stored nowhere: event and record say only that the field was changed, or that the form held it already. The filter lives in memory. After a reload it starts from the stored ledger and
work context; the guide's own ledger is not stored, so what was entered in a guided run before a reload is not known after it.

Limits: text that stood on a screen before the person answered is not theirs and is not searched; a value of one or two
characters, a one-word value written with other capitals in a sentence of Synforma's own (in the application's text, in keys and in
addresses capitals do not matter), an everyday word in such a sentence ("Open tab …" for the answer "Open"), and one the application rewrote ("Tom" for "Tom Reyes", a date in words), is not recognised inside other text.
A later discovery reads the application's records like any other screen, and a screen recording shows what was on the screen.

Enforced in code: `lib/synforma/interaction/telemetry.ts` (`isSensitiveField`, `classifyKey`; key values
are classified and discarded synchronously), `snapshot.ts` (no text bodies), `runner.ts` / `observer.ts`
(outcome events carry labels only), `demonstration.ts` (semantic trace only). `verify/friction.spec.js`
checks that typed values never appear in event payloads; `verify/demo-judgment.spec.js` checks events, audit, approvals and the exported file for the values of a judgment; `verify/epics.spec.js` checks the same for a
reconstructed demonstration. The Settings page shows the collection table above, verbatim in substance,
next to the consent wording (`components/settings/sensing-section.tsx`).

### What is inferred, and what is not

Synforma infers **interaction states** with uncertainty: fluent, visual search, decision uncertainty,
knowledge gap, policy uncertainty, error recovery, workflow friction, unknown. Every inference stores its
evidence and alternatives.

Synforma never infers, stores or displays: emotion, stress, personality, intelligence, motivation as a
trait, mental health, neurodivergence, "performer" rankings, or any employee-worth score. Interaction
features exist only to improve the current person's interaction with the current task. They are never
used to identify, authenticate or rank a person.

### The behavioral firewall

- **Employee-private**: assistance preference, proficiency per step, interaction windows, individual
  friction history, "why this appeared" records.
- **Employer-visible**: aggregate friction by workflow step, completion rates, intervention effects,
  system-vs-human recommendations. Cohorts below a minimum size must be suppressed.

In this prototype all data lives in one browser (localStorage), so the firewall is a data-model boundary,
not yet an access-control boundary. The data model in `docs/ARCHITECTURE.md` keeps private collections
separate so a server deployment can put them behind per-user authorization and expose only aggregates to
admin roles (the Supabase backend in `docs/ROADMAP.md`).

### Controls the person has

- See the collected categories and the live feature windows (employee view, "what Synforma sees").
- Pause sensing (visible state), or turn interaction sensing off in Settings.
- Choose how Synforma helps: Just do it · Work with me · Teach me · Stay out of the way.
- Dismiss any assistance; mark it not helpful; "why this?" on every card.
- Decide every judgment field, or enter it themselves; see before approving where each value comes from.
- Export, import and delete everything (Settings).

### Regulatory posture (design intent, not legal advice)

Designed to stay clear of workplace emotion recognition and biometric identification. Behavioral
telemetry remains personal data: purpose limitation, minimization, transparency and retention controls
apply. Jurisdiction-specific review is required before any workplace deployment.

## Threat model

Synforma is a privileged layer that observes and acts inside enterprise software. This prototype runs
entirely in one browser against a bundled sandbox, but the design must already assume the production
threats.

### Assets

Work Graph and programs; run events and interaction windows (personal data); approval records, ledger
and audit log; the ability to act in target applications; the optional language-model API keys
(server only).

### Threats and mitigations

| Threat | Mitigation in this build | Production requirement |
|---|---|---|
| Prompt injection from page content (a page says "ignore instructions and delete records") | The model never decides authorization or executes; it returns structured JSON validated with Zod against fixed enums; page content reaches it only as labels, keys, options and routes, inside delimited blocks it cannot close and that the system prompt declares to be data; a model answer can lower a step's automation, never raise it above what the rules give without the model; actions come from the deterministic planner and require the semantic target to exist in the live snapshot | Strict tool allow-lists, policy service outside the model, content sanitization, action previews |
| The decision model picks the wrong renamed field | It is asked only when the lexical rules found nothing, always with "none of these" among the options; a choice is acted on only at probability ≥ 0.8, recorded with its probability, and re-verified by execution like any other fill; the person can turn decisions off in Settings | Thresholds calibrated per application from outcomes; a second opinion from the language model on low-margin choices |
| Model hallucination leading to action | Actions resolve only to elements present in the live snapshot; commit actions are approval-gated; a judgment step can never become `act`, and no value is entered in a judgment field unless a person gave it for that field; DO_NOTHING is a first-class policy outcome | Golden evaluation suite on every prompt or model change |
| A control whose name Synforma does not recognise, or not in its languages | In a run, an unknown button or menu item asks for approval unless discovery saw that same control, on that same screen, only navigate or disclose (no status message, no record page), or it has disclosure semantics; a safe word in front of an unknown one ("Open dispute") does not make a name safe; destructive wording in English and Spanish, in the name or in the dialog's name or heading, is never performed; the check reads the live control in the moment before the click, so a rename cannot turn a routine click into a deletion | Vocabulary per tenant language; effect observed at the network layer (a click that writes is seen to write) |
| Discovery activates something that writes | Commit and destructive controls are never tried whatever their role, unknown buttons are never tried, dialogs are left by an unambiguous Cancel, Close or No, else by Escape; switches and checkboxes outside a form, or with such wording, are not flipped. **Not covered:** an unknown menu item is still tried, so one that writes at once under a neutral name, or a name in another language, can be activated (a decision model, when configured, stops those it puts at 0.95 or above); a form that saves each switch immediately has it flipped and flipped back | Discover against a test tenant or with a read-only account; block writes at the network layer during discovery |
| An agent decides what only a person knows | One guard on the live field, a question without a recommendation, and no approval request while a judgment field is unanswered or holds something else. On every form nothing else is entered but what the plan binds to a requirement nobody flagged, in the field just found for it; the approval names that requirement for each value, and its boxes are ticked by the person. **Not covered:** a plan can bind a requirement to the wrong field, and a bound value is what a rule made of the requirement; both show in the approval | Objective review that confirms the flags; per-tenant list of fields that are always a person's |
| Unauthorized autonomous writes | Discovery never executes a control recognised as a commit; the runner's default policy asks before any commit and any click of unknown effect; an approval counts for one live control (name, dialog, section, address) and is stored with it and the payload, without what a person decided; `commits: "auto"` only for simulations and when the person turned approvals off | Approval tokens bound to user, action, target, parameter hash, expiry; policy classes A–D enforced server-side |
| Sensitive data in telemetry | Keyboard metadata only; sensitive fields suppressed; no screenshots; labels-only outcome events; verification scripts check for typed values in events | Org deny-lists, redaction at the client, retention classes |
| Cross-tenant leakage | Single-tenant local store | `org_id` on every row, row-level security, per-user private collections |
| Compromised extension / supply chain | Not applicable (no extension yet); dependencies pinned in the lockfile | Signed releases, dependency scanning, controlled CI/CD, security review of the extension permission model |
| Key theft | No durable secrets in the browser; keys are read only inside the server-side provider registry; error messages hold no text of an upstream server; the status endpoint reveals provider and model name only, and a name that could be something else is withheld | Short-lived OAuth/OIDC tokens, managed secret store |
| A stolen agent token (`SYNFORMA_MCP_TOKEN`) | It opens three tools that answer from their input: no stored data, no model, no spending, no action in any application. The token is compared in constant time and never logged or returned, guessing is rate limited, and a token can be replaced without an interruption. Whoever holds it can read the rules, which are also in this repository, and use up the holders' rate limit. Requests without a token have limits of their own, per client and per instance, and cannot lock the holders out, from the same address either | One token per agent with an owner, an expiry and a record of use; OAuth |
| An outside agent describes a control wrongly, by mistake or because a page told it to | Evidence is not accepted, the flags and a dialog only tighten an answer, tabs and links with consequential or unknown names ask unless their address opens another page of the same site, switches ask, going ahead in an unknown dialog asks, and a missing name, key or address asks. **Not covered:** a wrong name, role, address or kind gives the answer for that wrong description; a checkbox that takes effect at once is taken for a draft unless the caller says `commits`; and the gate cannot make an agent follow the answer. It is advisory | A component that reads the live control itself and performs the action, so that the description and the control cannot differ |
| Abuse of the model routes (planner, decisions, probe) by anyone who has the URL | Same-origin check, rate limits per client and per instance, a daily budget across instances that fails closed, request schema and body size limits, deadlines; no user content is stored server-side. A script that forges browser headers can still use up the day's budget ("Protecting the model routes") | Authenticated routes, per-tenant quotas, an atomic shared counter; the provider's own spend limit in every deployment |
| Poisoned workflow learning | Nodes carry provenance and trust state; inferred nodes never overwrite observed facts; claims record contradictions and the runner stops on conflict | Human confirmation edges; drift verification before promotion; owner review of demonstrated workflows (governance lifecycle) |
| Over-broad autonomy | Autonomy Contract per workflow: consequential writes ask, destructive never; the UI cannot set classes C/D to automatic; the runner abandons a whole-workflow agent run on a class the contract forbids | Approval tokens bound to parameter hashes; permission and authority graph (can technically / is authorized / Synforma may / always ask) |
| Unrecoverable agent mistakes | Provenance ledger with before/after state; every performed attempt is an entry, with its real result; the last run's fills can be put back while the frame is on their form and the fields still hold them. **Not covered:** a submitted record cannot be undone here; the plan and the approval request say so before it happens | Compensating actions through connectors; time-range rollback |
| Surveillance misuse by admins | Aggregates only in Measure; recommendation classes never single out a person | Minimum cohort size, role-based firewall tests |

### Explicit non-goals

No emotion recognition, no employee ranking from telemetry, no covert influence, no engagement
maximization. If a feature only works when hidden from the person, it is not built.

## Event schema

Events are append-only `RunEvent { id, runId, t, type, stepId?, message?, data? }`
(`lib/synforma/types.ts`). They are the only source of metrics. Timestamps are wall-clock ms; pointer
windows also carry their own duration. A production stream adds `orgId`, `sessionId`, a pseudonymous
`userId`, `monotonicMs`, `pageStateVersion`, `schemaVersion`, `clientVersion` and an idempotency key.

| type | emitted by | data |
|---|---|---|
| `run_started` | UI | actor, mode, preference; synthetic runs add persona, capabilities, `simulated: true` |
| `screen_visited` | UI (optional) | url |
| `step_entered` / `step_completed` | runner, observer | title, mode, durationMs |
| `trust_decision` | runner (when `policy.trust` is set) | decision, risk, reasons, actionClass |
| `action_executed` | runner | action (kind, label, targetName; its value when Synforma chose it, `decidedByPerson` instead when a person did), ok, durationMs, regrounded, regroundedTo, error |
| `action_regrounded` | runner | from, to (semantic key), toName (accessible name), `change { type: "ui_element_changed", screen, affectedStep, detectedAt, risk }` |
| `action_failed` | runner | action, error / reason |
| `validation_error` | runner, observer | alerts[] (application text) |
| `backtrack` | observer | from, to |
| `hesitation` | observer (time-only fallback), synthetic runner (`simulated: true`) | idleMs / reason |
| `wrong_screen` | observer | url |
| `pointer_window` | observer | PointerWindow aggregates (no coordinates) |
| `keyboard_window` | observer | KeyboardWindow metadata (no key values) |
| `friction_inferred` | observer; synthetic runs (`simulated: true`, persona) | state, confidence, evidence[], alternatives[], ruleVersion, targetKey |
| `assistance_shown` / `assistance_dismissed` | UI | interventionId, helpful? |
| `intervention_withheld` | UI | candidates[], reason (DO_NOTHING won, or control cohort) |
| `assist_requested` / `assist_completed` | UI + runner | stepId, via (assist / get_it_done) |
| `approval_requested` / `approval_granted` / `approval_denied` | runner | payload (field → value, without what a person decided), sources (field → person · context · suggested · rule · application · changed), decidedByPerson[], statements[] (requirement ids), boxes[] and undecided[] (names), actionClass, control (its name now), why, and plannedName when the plan has another name |
| `outcome_verified` | runner, observer | url, onOutcomeScreen, requirementsMet[], labels[] |
| `run_completed` / `run_abandoned` / `run_failed` | runner, observer, UI | requirementsMet, reason (approval denied · validation · conflicting sources · contract forbids autonomy · needs approval · judgment left to a person, with fields[] and why · outcome screen not reached) |
| `proficiency_updated` | UI | stepId, level, unassistedSuccesses, faded |
| `planner_call` | UI | task, provider, model, modelReported, latencyMs, inputTokens, outputTokens, attempts; fallbackReason when the heuristic result was used. No text |
| `note` | any | free-form, always human-readable; the runner uses it for `judgmentAsked` and `judgmentAnswered` (field names), `skippedJudgment`, `notEntered` with the reason when the write guard refused, `stoppedBeforeCommit`, `skipped`, and `notActivated` with the reason when the control changed before the click |

`ledger_rollback`, `demonstration_recorded` and `claim_contested` are declared in `RunEventType`; in
this build rollback and demonstration are recorded as audit entries (`components/trust/use-trust-layer.ts`)
and contested claims live in the claims collection rather than the event stream.

Struggle signals (`StruggleSignal`) are derived from events and drive the decision policy; hypotheses,
interventions, approvals, ledger entries and audit entries are separate collections (see the data model
in `docs/ARCHITECTURE.md`).

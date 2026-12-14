# APILinter MCP Server

The OpenAPI MCP Server powers seamless communication between LLM and REST APIs by implementing the Model Context Protocol (MCP).

![Claude Code scores demo/library-api.yaml with the zally tools (2/10, Critical), fixes its 36 MUST violations, and scores it again (7/10, Good)](demo/screenshots/claude-code.gif)

Claude Code with this server: it scores an OpenAPI specification, fixes the MUST violations and scores it again. Claude's working time plays at double speed. See [demo/](demo/README.md) to record it yourself.

## Features

| Capability | Implemented | Notes |
|-----------------------|-------------|-------|
| **Structured Logging** |  ✅  |  |
| **Metrics & Monitoring** |  ✅  |  |
| **Circuit Breakers** |  ✅  |  |
| **Retry Pattern** |  ✅  |  |
| **Health Checks** |  ✅  |  |
| **API Documentation** | ✅ | OpenAPI 3.0 at `/openapi.json` and an MCP reference, generated from the server (see [API Documentation](#api-documentation)) |
| **Rate Limiting** | ✅ | Per client IP on `/mcp`, in memory (see [Security](#security)) |
| **Security Controls** | ✅ | Host and Origin validation, security headers, request size limit, sanitized errors, optional `/metrics` token |
| **Error Handling** |  ✅  |  |
| **OpenTelemetry** | ✅ | Traces (MCP, HTTP, Zally calls) and OTLP metrics, off by default (see [OpenTelemetry](#opentelemetry)) |

## MCP Protocol Compliance

| Feature | Implemented | Notes |
|---------|-------------|-------|
| **Protocol Specification** |  ✅  |  2026-07-28 (MCP TypeScript SDK v2). Older clients (2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05) are served through the stateless `initialize` fallback |
| **MCP Authentication** | ❌ | not necessary |
| **Session Managment** |  ❌  |  Stateless: one server instance per request; GET/DELETE answer 405 |
| **Tools Support** | ✅ | `validate_api_specification` `list_rules` `calculate_api_quality_score` `get_rule_categories`. All tools are annotated read-only and return `structuredContent` described by an `outputSchema` |
| **Resources Support** | ✅ | `zally://rules` (every rule, JSON) and `zally://rules/{code}` (the rules with a code, Markdown), with code completion |
| **Prompts Support** | ✅ | `api_design_review` |
| **Streamable HTTP Transport** | ✅ | |
| **SSE Transport** | ❌ | not planing |
| **STDIO Transport** | ✅ | `target/stdio.js` for local hosts (see [Running over stdio](#running-over-stdio)) |
| **SDK Client** | ✅ | <https://github.com/jbovet/zally-mcp-server.git> |

## Installation

Requires Node.js 22.15 or later (`.nvmrc` pins 24: run `nvm use`).

1. Clone the repository:

```bash
   git clone git@github.com:jbovet/zally-mcp-server.git
   cd zally-mcp-server
```

Project Structure:

- ```src/```: Contains the TypeScript source code.
  - ```circuitbreaker/```: Circuit breaker and retry implementation.
  - ```config/```: Configuration files.
  - ```controllers/```: Express controllers, including the StreamableHttp controller.
  - ```models/```: TypeScript interfaces for data models.
  - ```repositories/```: Data access layer for API Linter.
  - ```services/```: Business logic for API Linter and MCP integration.
  - ```utils/```: Utility classes, including HTTP clients, error handling, logging and tracing helpers.
  - ```telemetry.ts``` / ```instrument.ts```: OpenTelemetry setup, loaded first by both entry points.
- ```target/```: Compiled JavaScript files (`npm run build`).
- ```client/```: TypeScript client SDK, a separate package (see [client/README.md](client/README.md)).
- ```example/```: Example MCP client over Streamable HTTP.
- ```package.json```: Project metadata and dependencies.
- ```tsconfig.json```: TypeScript configuration file.
- ```README.md```: Project documentation.

1. Install dependencies:

```bash
npm install
```

2. Build the project:

```bash
npm run build
```

## Configuration

Environment variables:

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3000` | Server port, `1` to `65535` |
| `APILINTER_URL` | `http://localhost:8080` | API Linter (Zally) service URL, `http` or `https` |
| `APILINTER_TIMEOUT` | `10000` | Timeout of each request to the API Linter, in ms |
| `APILINTER_MAX_RETRIES` | `3` | Retry attempts when the API Linter fails (unreachable, 5xx, 408, 429). Rejected requests (4xx, a specification it cannot parse) are not retried |
| `APILINTER_INITIAL_DELAY` / `APILINTER_MAX_DELAY` | `500` / `5000` | Retry backoff bounds, in ms |
| `APILINTER_FAILURE_THRESHOLD` | `5` | Consecutive API Linter failures that open the circuit breaker. Rejected requests do not count |
| `APILINTER_RESET_TIMEOUT` | `30000` | Time before the open circuit is retried, in ms. The circuit then lets one trial call through; until it ends, the other calls fail fast as if the circuit were still open |
| `HEALTH_CHECK_INTERVAL` / `HEALTH_CHECK_TIMEOUT` | `60000` / `5000` | Health check interval and initial check timeout, in ms |
| `HEALTH_CHECK_REQUEST_TIMEOUT` | `2000` | Timeout of the single request a health check sends to Zally, in ms. Health checks are not retried and skip the circuit breaker, so `/health` answers within this time; keep it below your probe's timeout (3 s in the Docker `HEALTHCHECK`) |
| `RULES_CACHE_TTL_MS` | `300000` | How long the rule set is cached for `list_rules`, `get_rule_categories` and the resources, in ms. `0` disables the cache. Health checks always ask Zally |
| `SHUTDOWN_TIMEOUT_MS` | `5000` | How long requests in flight get to finish after `SIGTERM` or `SIGINT`, in ms. See [Shutdown](#shutdown) |
| `LOG_LEVEL` | `info` | `error`, `warn`, `info`, `http` or `debug` |
| `NODE_ENV` | `development` | `production` writes one JSON object per log line; `development` and `test` write readable console lines |

`/health` answers `503` while Zally is unreachable. Use it as a readiness probe rather than a liveness probe: restarting this server does not bring Zally back.

A failed call to Zally is logged once, at error level, with the reference the MCP client gets in its error; the retries and intermediate steps are logged at `debug` level.

### Shutdown

On `SIGTERM` or `SIGINT` the HTTP server stops accepting connections and lets the requests in flight finish, for up to `SHUTDOWN_TIMEOUT_MS`. Keep-alive connections close as soon as they are idle. Past that deadline the remaining requests are aborted, with their calls to Zally and the retries, then telemetry is flushed (for at most 2 s) and the process exits. It exits at most `SHUTDOWN_TIMEOUT_MS` + 2 s after the signal: keep that below the grace period of your orchestrator (10 s for `docker stop`, 30 s by default on Kubernetes).

A request is also aborted when its MCP client disconnects or cancels it: the call to Zally in flight is cancelled and no retry starts. A cancelled call does not count as a Zally failure for the circuit breaker or the metrics (outcome `cancelled`, see [Golden signals](#golden-signals)).

### Security

| Variable | Default | Description |
|----------|---------|-------------|
| `ALLOWED_HOSTS` | `localhost,127.0.0.1,[::1]` | Hostnames accepted in the `Host` header of `/mcp` requests (any port). **Set it to the name clients use** when the server is reached by another name (container name, DNS, ingress). `*` disables the check |
| `ALLOWED_ORIGINS` | `http://localhost:3000,http://127.0.0.1:3000` | Exact `Origin` values allowed to call `/mcp` from a browser. Requests without `Origin` (non-browser clients) are allowed |
| `RATE_LIMIT_MAX` | `100` | Requests per client IP to `/mcp` in each window. `0` disables rate limiting |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Rate limit window, in ms |
| `TRUST_PROXY` | `false` | Express [`trust proxy`](https://expressjs.com/en/guide/behind-proxies.html): `true`, a hop count such as `1`, or trusted addresses/subnets. Set it behind a reverse proxy or load balancer, or every client shares the proxy's rate limit. Prefer a hop count or the proxy's addresses over `true`: `true` trusts any `X-Forwarded-For`, so a client can spoof it to dodge the rate limit |
| `MAX_REQUEST_BODY_SIZE` | `4194304` (4 MiB) | Largest `/mcp` request body, in bytes; larger requests get `413` |
| `METRICS_TOKEN` | _(unset)_ | When set, `/metrics` requires `Authorization: Bearer <token>` (Prometheus `authorization` scrape setting) |

Invalid values stop the server at startup with an error naming the variable: text or negative numbers where an integer is expected, `0` for a timeout, interval or failure threshold, an unknown `LOG_LEVEL` or `NODE_ENV`, an `APILINTER_URL` that is not an http(s) URL.

### OpenTelemetry

Telemetry is off unless one of these is set; then the standard [OpenTelemetry SDK variables](https://opentelemetry.io/docs/specs/otel/configuration/sdk-environment-variables/) apply (`OTEL_EXPORTER_OTLP_PROTOCOL`, `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_TRACES_SAMPLER`, `OTEL_RESOURCE_ATTRIBUTES`, ...).

| Variable | Default | Description |
|----------|---------|-------------|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | _(unset)_ | OTLP collector base URL, e.g. `http://otel-collector:4318`. Turns on traces and metrics over OTLP/HTTP (protobuf) |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` / `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` | _(unset)_ | Per-signal endpoints; either one also turns telemetry on |
| `OTEL_TRACES_EXPORTER` / `OTEL_METRICS_EXPORTER` | `otlp` | Exporters (`otlp`, `console`, `none`; metrics also `prometheus`). Setting either turns telemetry on. A signal with neither an exporter nor an OTLP endpoint is not exported: `OTEL_TRACES_EXPORTER=console` alone exports no metrics |
| `OTEL_SERVICE_NAME` | `zally-mcp-server` | `service.name` of the telemetry |
| `OTEL_SDK_DISABLED` | `false` | `true` turns telemetry off whatever else is set |

## Running the Server

> **_NOTE:_**  before, you  need run Zally Server, you can check the doc here <https://github.com/zalando/zally?tab=readme-ov-file#quick-start-guide>

Start the server with:

```bash
npm run dev
```

The MCP Server will run in Streamable HTTP mode on endpoint: <http://localhost:3000/mcp>

To use it from Claude Code, Claude Desktop, VS Code, Cursor or another agent, see [Connecting an agent](#connecting-an-agent).

### Running over stdio

Local MCP hosts (Claude Desktop, Claude Code, ...) can launch the server as a subprocess instead of connecting over HTTP. Build once (`npm run build`), then point the host at `target/stdio.js`: [Connecting an agent](#connecting-an-agent) shows how for each agent.

Over stdio, stdout carries the MCP protocol and all logs go to stderr. The HTTP settings (Host/Origin allowlists, rate limiting, body size, `/health`, `/metrics`) do not apply: the only client is the process that started the server. Both the 2026-07-28 and the 2025 protocol revisions are served.

### Docker image

Every release is published to the GitHub Container Registry as `ghcr.io/jbovet/zally-mcp-server`, for `linux/amd64` and `linux/arm64`. Use a version tag (`0.1.0`, or `0.1` for the latest patch); `latest` follows the newest release. The image runs as the non-root `node` user and works with a read-only root filesystem. It contains only the compiled server and its production dependencies, without npm or yarn.

Over HTTP:

```bash
docker run -d --name zally-mcp -p 3000:3000 \
  -e APILINTER_URL=http://zally.example.internal:8080 \
  --read-only --cap-drop ALL --security-opt no-new-privileges \
  ghcr.io/jbovet/zally-mcp-server:latest
```

The MCP endpoint is then <http://localhost:3000/mcp>. When clients reach the container by another name, such as a Compose service or a Kubernetes Service, add that name to `ALLOWED_HOSTS` (for example `-e ALLOWED_HOSTS=zally-mcp,localhost`), or `/mcp` answers `403 Invalid Host header`. Browser clients also need their exact origin in `ALLOWED_ORIGINS`, including the port they use.

The image's `HEALTHCHECK` asks `/health`, which fails while Zally does not answer. Treat it as a readiness signal; Kubernetes ignores it, so set a readiness probe on `/health` there.

Over stdio, for Claude Desktop or Claude Code, run the container with `-i` and `target/stdio.js`. Leave out the health check, since there is no HTTP server, and use `host.docker.internal` to reach a Zally on your machine:

```json
{
  "mcpServers": {
    "zally": {
      "command": "docker",
      "args": ["run", "-i", "--rm", "--no-healthcheck",
               "-e", "APILINTER_URL=http://host.docker.internal:8080",
               "ghcr.io/jbovet/zally-mcp-server:latest", "node", "target/stdio.js"]
    }
  }
}
```

Each release carries signed build provenance and an SBOM. Check the provenance with:

```bash
gh attestation verify oci://ghcr.io/jbovet/zally-mcp-server:latest --owner jbovet
```

#### Publishing a release

1. Set the new version in `package.json` (for example `npm version 0.1.0 --no-git-tag-version`), and merge it to `main`.
2. Tag that commit and push the tag: `git tag v0.1.0 && git push origin v0.1.0`.

The [Release image](.github/workflows/release.yml) workflow checks that the tag matches `package.json`, then runs the linter and the tests. It builds the image and stops if it has a fixable HIGH or CRITICAL vulnerability. Otherwise it pushes `0.1.0`, `0.1` and `latest` (and `1` from 1.0.0 on); pre-release tags such as `v0.2.0-rc.1` do not move `latest`. Pull requests build and scan the same image, so a problem shows up before the tag.

The first push creates the package as private. Make it public once, under the package's settings (Change visibility).

## Connecting an agent

An agent either connects to a running server over HTTP, or starts the server itself over stdio:

- **HTTP**: start the server (`npm run dev`, the [Docker image](#docker-image) or `docker compose up --build`) and give the agent `http://localhost:3000/mcp`. One server serves every agent, no sign-in is needed, and with telemetry on, the calls show up on the [dashboard](#dashboard).
- **stdio**: build once (`npm run build`). The agent starts `node /absolute/path/to/zally-mcp-server/target/stdio.js` for each session, with `APILINTER_URL` set to your Zally (`http://localhost:8000` for the Docker Compose stack). The server needs Node.js 22.15 or later: if the `node` on your `PATH` is older, use the full path of a newer one instead of `node`. See [Running over stdio](#running-over-stdio).

### Claude Code

```bash
claude mcp add --transport http zally http://localhost:3000/mcp
```

This repository's [.mcp.json](.mcp.json) does the same: Claude Code started in this folder asks whether to use it. Add `--scope user` to use the server in every project, or `--scope project` to write it to the project's `.mcp.json` for everyone. `/mcp` shows it connected, with 4 tools. Over stdio:

```bash
claude mcp add zally --env APILINTER_URL=http://localhost:8080 -- node /absolute/path/to/zally-mcp-server/target/stdio.js
```

### Claude Desktop

Claude Desktop starts local servers over stdio. Open **Settings → Developer → Edit Config**, add the server to `claude_desktop_config.json` (in `~/Library/Application Support/Claude/` on macOS, `%APPDATA%\Claude\` on Windows), then restart Claude Desktop:

```json
{
  "mcpServers": {
    "zally": {
      "command": "node",
      "args": ["/absolute/path/to/zally-mcp-server/target/stdio.js"],
      "env": { "APILINTER_URL": "http://localhost:8080" }
    }
  }
}
```

To run it from the Docker image instead, see [Docker image](#docker-image).

### VS Code (GitHub Copilot)

Add the server to `.vscode/mcp.json` in the workspace, or run **MCP: Add Server** from the Command Palette. The tools are then available in Copilot Chat's agent mode:

```json
{
  "servers": {
    "zally": { "type": "http", "url": "http://localhost:3000/mcp" }
  }
}
```

Over stdio, the entry is `{ "type": "stdio", "command": "node", "args": ["/absolute/path/to/zally-mcp-server/target/stdio.js"], "env": { "APILINTER_URL": "http://localhost:8080" } }`.

### Cursor

Add the server to `.cursor/mcp.json` in the project, or to `~/.cursor/mcp.json` for every project:

```json
{
  "mcpServers": {
    "zally": { "url": "http://localhost:3000/mcp" }
  }
}
```

Over stdio, use `command`, `args` and `env`, as for [Claude Desktop](#claude-desktop).

### Gemini CLI

```bash
gemini mcp add --transport http zally http://localhost:3000/mcp
gemini mcp list   # ✓ zally: http://localhost:3000/mcp (http) - Connected
```

This writes `.gemini/settings.json` in the current folder, which Gemini CLI must trust; `--scope user` writes `~/.gemini/settings.json` instead. Over stdio:

```bash
gemini mcp add zally node /absolute/path/to/zally-mcp-server/target/stdio.js -e APILINTER_URL=http://localhost:8080
```

### Codex CLI

```bash
codex mcp add zally --url http://localhost:3000/mcp
```

This adds `[mcp_servers.zally]` to `~/.codex/config.toml`. Over stdio:

```bash
codex mcp add zally --env APILINTER_URL=http://localhost:8080 -- node /absolute/path/to/zally-mcp-server/target/stdio.js
```

### Windsurf

Add the server to `~/.codeium/windsurf/mcp_config.json`, which Cascade's MCP settings also open:

```json
{
  "mcpServers": {
    "zally": { "serverUrl": "http://localhost:3000/mcp" }
  }
}
```

### Other agents

Any MCP client with the Streamable HTTP transport can use `http://localhost:3000/mcp`: the server answers the 2026-07-28 protocol revision and the 2025 ones (see [MCP Protocol Compliance](#mcp-protocol-compliance)). Over stdio, give the client the command `node`, the argument `/absolute/path/to/zally-mcp-server/target/stdio.js` and the `APILINTER_URL` environment variable.

An agent that reaches the server by another name than `localhost`, from another machine or container for example, needs that name in `ALLOWED_HOSTS`, and a browser-based client needs its origin in `ALLOWED_ORIGINS` (see [Security](#security)). The rate limit, 100 requests a minute per client IP by default, applies to every agent on the same machine together.

## OpenTelemetry

With telemetry on (see [Configuration](#opentelemetry)), a tool call over HTTP produces one trace:

```text
POST /mcp                                   HTTP server span (http.route=/mcp)
└─ request handler - /mcp                   Express
   └─ tools/call validate_api_specification MCP server span (gen_ai.tool.name, mcp.protocol.version, ...)
      └─ apilinter.validateSpec             Zally call: apilinter.attempts, apilinter.circuit_breaker.state
         └─ POST                            HTTP client span, one per attempt; sends traceparent to Zally
```

The same trace in Grafana (Explore → Tempo):

![A validate_api_specification call in Grafana Tempo: POST /mcp, the request handler, the tools/call span, apilinter.validateSpec and the POST to Zally](demo/screenshots/04-trace.png)

- **MCP spans and metrics** come from the MCP SDK and follow the [MCP semantic conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/mcp/): `tools/call <tool>`, `prompts/get <prompt>`, `resources/read` (with `mcp.resource.uri`), and the `mcp.server.operation.duration` histogram. A client that sends trace context in `params._meta` becomes the parent of the MCP span.
- **HTTP**: `http.server.request.duration` and `http.client.request.duration` metrics. `/health` and `/metrics` requests and the background Zally health checks are not traced.
- **Zally calls**: `apilinter.request.duration` (by `apilinter.operation`, `apilinter.outcome` and `error.type`, retries included), `apilinter.retries` and the `apilinter.circuit_breaker.state` gauge, the same signals as the Prometheus `apilinter_*` metrics below.
- **Saturation**: `http.server.active_requests`, the requests to `/mcp` being served, and the Node.js runtime metrics (event loop delay and utilization, heap, garbage collection) from `@opentelemetry/instrumentation-runtime-node`, over HTTP and stdio alike.
- **Logs** written inside a trace carry its `trace_id` and `span_id`.
- **Prometheus** `/metrics` is independent of OpenTelemetry.
- **stdio** works the same way, rooted at the MCP span. Console exporter output goes to stderr with the logs.
- The default resource detectors add host and process attributes (`host.name`, `process.owner`, `process.command`, ...). Use `OTEL_NODE_RESOURCE_DETECTORS` (e.g. `env,os`) to trim them.

Try it locally with Jaeger:

```bash
docker run --rm -d --name jaeger -p 16686:16686 -p 4318:4318 jaegertracing/jaeger:latest
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 OTEL_METRICS_EXPORTER=none npm run dev
```

Then call a tool and open <http://localhost:16686> (service `zally-mcp-server`).

Or run everything with Docker Compose: `docker compose up --build` starts Zally, the MCP server (<http://localhost:3000/mcp>) and [`grafana/otel-lgtm`](https://github.com/grafana/docker-otel-lgtm) (OTLP collector, Tempo, Prometheus and Grafana in one image). The MCP server exports traces and metrics to it; open Grafana at <http://localhost:3001> (the [golden signals dashboard](#dashboard); Explore → Tempo for traces, Prometheus for `mcp_server_operation_duration_seconds` and `http_server_request_duration_seconds`). It also starts Jaeger: `otel-lgtm` forwards every trace to it, so the same traces are in the Jaeger UI at <http://localhost:16686>. OTLP is also published on `localhost:4317`/`4318`, so `npm run dev` on the host can export to the same backend.

Zally runs from the only build of its image (2020, `linux/amd64`, emulated on arm64 hosts), pinned by digest, on PostgreSQL 18. The MCP server starts once Zally's health check passes, about 30 seconds after `up`. Compose files before PostgreSQL 18 kept PostgreSQL 13 data in a `postgres-data` volume, which PostgreSQL 18 cannot read: the database now lives in a new `pgdata` volume, and the old one can be removed (`docker volume ls`, then `docker volume rm`).

## Golden signals

The four golden signals, in Prometheus (`/metrics`) and OpenTelemetry:

| Signal | Prometheus | OpenTelemetry |
|---|---|---|
| **Latency** | `http_request_duration_seconds`, `mcp_tool_duration_seconds`, `apilinter_request_duration_seconds` | `http.server.request.duration`, `mcp.server.operation.duration`, `apilinter.request.duration` |
| **Traffic** | `http_requests_total` by `route` (the route pattern; `unmatched` for anything else, so random paths cannot add series), `mcp_tool_invocations_total` by `tool` | the same histograms' counts, per MCP method and tool |
| **Errors** | `mcp_tool_invocations_total{status}`, `apilinter_request_duration_seconds{outcome}`, `mcp_requests_rejected_total{reason}`, `http_requests_total{status_code}` | `error.type` on the MCP and API linter durations |
| **Saturation** | `mcp_requests_in_flight`, Node.js runtime (`nodejs_eventloop_lag_p99_seconds`, heap, CPU), `apilinter_circuit_breaker_state`, `apilinter_retries_total` | `http.server.active_requests` (`/mcp`), Node.js runtime (`nodejs.eventloop.delay.*`, `nodejs.eventloop.utilization`, `v8js.memory.heap.*`, `v8js.gc.duration`), `apilinter.circuit_breaker.state`, `apilinter.retries` |

The Prometheus duration histograms share their buckets: 10, 25, 50, 100 and 250 ms, then 0.5, 1, 2.5, 5, 10 and 30 s, so the 20-150 ms a validation usually takes falls across several of them. The OpenTelemetry runtime metrics are exported whenever metrics are, so OTLP-only deployments and stdio, which has no `/metrics`, have a saturation signal too.

Tool calls and API linter calls end in one of four outcomes: `success`, `rejected` (the request was refused, e.g. a specification that is not valid YAML or JSON: the caller's problem), `failure` (Zally unreachable or failing, the circuit open, or a bug) or `cancelled` (the MCP client disconnected or cancelled the request, or the server aborted it at the [shutdown](#shutdown) deadline: no verdict on Zally, and the circuit breaker ignores it). Alert on `failure`, not on `rejected` or `cancelled`. For example, the share of failed tool calls and an open circuit:

```promql
sum(rate(mcp_tool_invocations_total{status="failure"}[5m])) / sum(rate(mcp_tool_invocations_total[5m]))
apilinter_circuit_breaker_state{state="open"} == 1
```

`apilinter_*` metrics cover every call to Zally, the periodic health check (`operation="listRules"`) included.

### Dashboard

[grafana/dashboards/golden-signals.json](grafana/dashboards/golden-signals.json) is a Grafana dashboard of the four signals from the OTLP metrics, plus the latest traces from Tempo. `docker compose up --build` provisions it into `grafana/otel-lgtm` (with [grafana/provisioning/dashboards.yaml](grafana/provisioning/dashboards.yaml)): open Grafana at <http://localhost:3001>, then Dashboards → Zally MCP server → Zally MCP server - Golden signals. Compose exports metrics every 15 s (`OTEL_METRIC_EXPORT_INTERVAL=15000`), so the panels fill a minute or two after the first MCP calls. Elsewhere, import the JSON into a Grafana whose Prometheus receives the server's OTLP metrics (datasource uid `prometheus`) and whose Tempo has its traces (uid `tempo`).

![Golden signals dashboard during normal operation: overview, latency and traffic](demo/screenshots/01-golden-signals.png)

The OTLP names differ from the `/metrics` ones: dots become underscores and units become suffixes (`mcp_server_operation_duration_seconds`, `apilinter_request_duration_seconds`, `http_server_active_requests`, `nodejs_eventloop_delay_p99_seconds`), and attributes become labels (`mcp_method_name`, `gen_ai_tool_name`, `error_type`, `apilinter_outcome`). The MCP SDK sets `error_type="tool_error"` on every tool call that returned an error, rejections included, so the dashboard's Zally failure ratio, from `apilinter_outcome="failure"`, is the one that counts failures only. In the screenshot above, the 13.3% tool error ratio is a specification Zally cannot parse, rejected on every call, while the Zally failure ratio stays at 0%.

With Zally stopped for 90 seconds, its calls fail, tool latency rises while they retry, and the failures show up by type:

![Golden signals dashboard during a Zally outage: failure ratio, latency and errors by type](demo/screenshots/02-outage.png)

The circuit breaker opens, and it closes again once Zally is back:

<img src="demo/screenshots/03-circuit-breaker.png" alt="The API linter circuit breaker opening during the outage and closing once Zally is back, with the retries" width="518">

The screenshots were taken with [demo/](demo/README.md): a traffic script, the specifications it sends, and the steps to reproduce these views with Docker Compose.

### Alerts

[prometheus/alerts.yml](prometheus/alerts.yml) has Prometheus alerting rules on the `/metrics` names, for a Prometheus that scrapes the server (add the file to `rule_files`):

| Alert | Fires when | Severity |
|---|---|---|
| `ZallyMcpToolFailureRatioHigh` | more than 5% of tool calls fail (`status="failure"`, not `rejected`) for 5 minutes | critical |
| `ZallyMcpApiLinterCircuitOpen` | the circuit breaker in front of Zally was open in the last 5 minutes | critical |
| `ZallyMcpToolLatencyHigh` | the p95 of a tool's calls is over 2.5 s for 10 minutes | warning |
| `ZallyMcpEventLoopLagHigh` | the p99 event loop delay is over 100 ms for 5 minutes | warning |

[prometheus/alerts.test.yml](prometheus/alerts.test.yml) holds unit tests for the rules. Check and test them with `promtool`, for example through Docker:

```bash
docker run --rm -v "$PWD/prometheus:/rules:ro" --entrypoint promtool prom/prometheus:v3.16.0 check rules /rules/alerts.yml
```

```bash
docker run --rm -v "$PWD/prometheus:/rules:ro" --entrypoint promtool prom/prometheus:v3.16.0 test rules /rules/alerts.test.yml
```

CI runs both on every pull request.

## Testing the Server

Run the tests with:

```bash
npm run test
```

## Running the Example Client

To run the example interactive client for the MCP server, use the following command:

```bash
npx tsx example/simpleStreamableHttp.ts
```

This will start the interactive client, allowing you to test various commands and features of the MCP server.

```bash
> list-rules
> list-rules true
> validate-api ./my-api-spec.yaml
> validate-api-rules ./my-api-spec.json id
```

## API Documentation

- **HTTP endpoints**: an OpenAPI document, served at `GET /openapi.json` and kept in [docs/openapi.json](docs/openapi.json). It covers `POST /mcp` (headers, example requests for the 2026-07-28 and older protocol revisions, and every error status), `/health`, `/metrics` and itself. It is OpenAPI 3.0 rather than 3.1 because Zally checks every document against the 3.0 schema
- **MCP surface**: [docs/mcp-reference.md](docs/mcp-reference.md) lists the tools with every argument and result field, the resources and the prompts

Both files are generated from the server's own definitions:

```bash
npm run docs
```

The tests fail when the files are out of date, when a route is missing from the OpenAPI document, or when one of its example responses is not what the server actually answers.

## Tools

The MCP server provides the following tools for API Linting (arguments and result fields in [docs/mcp-reference.md](docs/mcp-reference.md)):

- `validate_api_specification`: Validates an API specification (OpenAPI/Swagger) against API Linter rules
  - Parameters: `spec` (API specification content), `ignoreRuleCodes` (optional rule codes to skip, the `code` values from `list_rules`, e.g. `"215"`). `ruleIds` is still accepted as a deprecated alias
  - Returns: Validation results with violations and formatting
  - **Retry Logic**: Retries validation requests in case of transient failures
  - **Circuit Breaker**: Stops validation requests if the API Linter service becomes unresponsive

- `list_rules`: Lists all available API Linter rules
  - Parameters: None
  - Returns: Every active linting rule with its details
  - **Retry Logic**: Retries rule listing requests in case of transient failures
  - **Circuit Breaker**: Prevents further requests if the API Linter service exceeds failure thresholds

- `calculate_api_quality_score`: Calculates the quality score of an API specification
  - Parameters: `spec` (API specification content), `ignoreRuleCodes` (optional rule codes to leave out of the score, the `code` values from `list_rules`, as for `validate_api_specification`)
  - Returns: Quality score with detailed breakdown

- `get_rule_categories`: Retrieves the categories of API Linter rules
  - Parameters: None
  - Returns: One category per rule type (MUST, SHOULD, MAY, HINT), most severe first, with what the type means and its number of rules

## Resources

The rule set is also exposed as resources, so a user or host can attach it as context instead of the model calling a tool:

- `zally://rules` (`application/json`): every active rule with its `code`, `title`, `type`, `url` and `isActive`
- `zally://rules/{code}` (`text/markdown`): the rules with that code, each with a link to its guideline, e.g. `zally://rules/215`. A code usually names one rule, but Zally can run rule sets that reuse guideline numbers (a MUST and a SHOULD rule 105, say): the resource then holds every rule with the code. Listed once per code in `resources/list`, and the `code` argument supports completion

Reads come from the rule cache (`RULES_CACHE_TTL_MS`), and 2026-07-28 results carry a matching cache hint. An unknown code answers `-32602` (invalid params).

## Prompts

The MCP server provides the following pre-configured prompts:

- `api_design_review`: Analyzes an API specification and provides comprehensive design feedback
  - Parameters:
    - `specification` (API specification content in JSON or YAML format)
    - `focusAreas` (optional comma-separated list of areas to focus on, e.g., "security,naming,consistency")
  - Returns: Structured API design feedback including:
    - Executive summary of API purpose and design
    - Strengths identification
    - Areas for improvement (naming, consistency, error handling, security, etc.)
    - Specific recommendations for API enhancement

## Security Notes

- **DNS rebinding protection**: `/mcp` checks the `Host` header (`ALLOWED_HOSTS`) and the `Origin` header (`ALLOWED_ORIGINS`) and answers `403` otherwise. `/health`, `/metrics` and `/openapi.json` skip the Host check so orchestrator probes that reach the pod by IP keep working
- **Rate limiting**: each client IP can make `RATE_LIMIT_MAX` requests to `/mcp` per window, so one client cannot flood Zally. Over the limit the server answers `429` with `Retry-After` and `RateLimit` headers and counts it in `mcp_requests_rejected_total{reason="rate_limit"}`. Counters live in memory, so with several replicas each one applies the limit on its own; behind a proxy set `TRUST_PROXY`
- **Request size limit**: bodies over `MAX_REQUEST_BODY_SIZE` are rejected with `413` before they are parsed or forwarded to Zally
- **Security headers** (Helmet): `X-Content-Type-Options`, `Content-Security-Policy`, `X-Frame-Options` and others; `X-Powered-By` is removed
- **No internal details in responses**: tool errors say only whether Zally rejected the specification or is unavailable, plus a reference to the server log entry; `/health` does not include upstream error messages
- **Metrics**: `/metrics` can require a bearer token (`METRICS_TOKEN`). Rejected requests are counted in `mcp_requests_rejected_total` by reason (`invalid_host`, `invalid_origin`, `rate_limit`)
- Uses Streamable HTTP transport in stateless mode
- All tool inputs are validated against their schemas before processing
- **Retry Logic and Circuit Breaker**: handle Zally failures gracefully

## Contributing

Contributions are welcome! Please feel free to submit a Pull Request.

1. Fork the repository
2. Create your feature branch (`git checkout -b feature/amazing-feature`)
3. Install dependencies (`npm install`)
4. Make your changes
5. Run the linter and the tests (`npm run lint` and `npm test`)
6. Commit your changes (`git commit -m 'Add some amazing feature'`)
7. Push to the branch (`git push origin feature/amazing-feature`)
8. Open a Pull Request

## License

This project is licensed under the MIT License. See the [LICENSE](LICENSE.md) file for details.

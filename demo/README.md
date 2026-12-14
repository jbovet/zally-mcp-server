# Demo: Claude fixes an API, Grafana shows the traffic

Material for recording the server at work: Claude Code fixes an OpenAPI specification with the Zally tools, and the Grafana golden signals dashboard shows the same traffic from the operations side.

| File | What it is |
|------|------------|
| `library-api.yaml` | The specification to fix: 47 violations, quality score **2/10 (Critical)** |
| `library-api.fixed.yaml` | One way to fix it: no MUST violations, score **7/10 (Good)**. A reference, and the valid specification for `traffic.mts` |
| `traffic.mts` | Sends a steady mix of MCP traffic, so the dashboard has data |
| `claude-code.tape` | Records scene 1 as `screenshots/claude-code.gif`, the GIF at the top of the main README, with [VHS](https://github.com/charmbracelet/vhs) |
| `../.mcp.json` | Connects Claude Code in this repository to the server at `http://localhost:3000/mcp` |

## Start the stack

```bash
docker compose up -d --build
```

This runs Zally, the MCP server on port 3000, Grafana on <http://localhost:3001> and Jaeger on <http://localhost:16686>. The MCP server sends its metrics and traces to Grafana.

## Scene 1: Claude Code fixes the specification

Run `claude` in the repository root and approve the `zally` server from `.mcp.json` when asked. Claude Code then calls the server over HTTP, so the session shows up in Grafana.

1. `/mcp`: `zally` is connected, with 4 tools, the rule resources and the `api_design_review` prompt
2. *Score demo/library-api.yaml with the zally tools*: **2/10 Critical**, 36 MUST, 5 SHOULD and 6 MAY violations
3. *Fix every MUST violation in the file, then score it again*: Claude edits the file, and the score rises to **7/10 Good**
4. *Why can't it reach 10/10?* Claude can read the rules as resources, for example `@zally:zally://rules/118` and `@zally:zally://rules/TBD`. This Zally runs two rule sets that disagree: one wants property names in snake_case and the other in camelCase. The Zalando set also wants the `_at` suffix on dates, which the camelCase rule then rejects. The remaining SHOULD violations keep the score at 7

Run `git checkout demo/library-api.yaml` between takes to restore the broken specification.

To record it without typing, run `vhs demo/claude-code.tape` from the repository root. The tape starts Claude Code with only the `zally` server, without your user settings and plugins, and with the zally tools and file edits allowed, then sends one prompt: score the specification, fix the MUST violations, score it again. Claude Code must be signed in, and the take takes as long as Claude does. Claude's answer differs from take to take: the main README's GIF is a take that reached 7/10, with Claude's working time played at double speed.

## Scene 2: the dashboard

Send traffic for a few minutes, so the charts have a shape:

```bash
node demo/traffic.mts --minutes 6   # Node.js 22.18 or later
```

It sends about 60 calls a minute, under the server's rate limit of 100 requests per client IP a minute (`RATE_LIMIT_MAX`). Claude Code on the same machine shares that limit: if you record scene 1 while the traffic runs, lower the traffic with `--rate 30`. Otherwise the requests over the limit get `429 Too many requests`.

- Dashboard: <http://localhost:3001/d/zally-mcp-golden-signals>, *Zally MCP server - Golden signals*. Pick a time range that matches the traffic
- One request as a trace: Grafana **Explore → Tempo**. Search for `{ name = "tools/call validate_api_specification" }` and open a trace. It shows `POST /mcp` → `tools/call validate_api_specification` → `apilinter.validateSpec` → the HTTP call to Zally
- An outage: while the traffic runs, `docker compose stop zally-server`, then `docker compose start zally-server` a minute or two later. The tools answer with an error and a reference ID, `/health` returns 503, the circuit breaker opens, and it closes again once Zally is back

The traffic includes a specification Zally cannot parse. It is answered as a rejected request, and its outcome shows up as `rejected` on the dashboard.

`HTTP errors on /mcp` shows some `405` answers even when everything works. Clients on the 2025 protocol revisions open a `GET /mcp` stream, and this stateless server answers it with 405, as the MCP specification allows.

## Screenshots

In `screenshots/`. `claude-code.gif` comes from `claude-code.tape`. The Grafana screenshots were taken with `traffic.mts` running (2 clients, about 60 calls a minute) and a 90-second Zally outage:

| File | What it shows |
|------|---------------|
| `claude-code.gif` | Scene 1 in Claude Code: the score goes from 2/10 to 7/10, with no MUST violations left |
| `01-golden-signals.png` | Overview, latency and traffic during normal operation: 0.84 tool calls/s, p95 under 100 ms, circuit breaker closed. The 13.3% tool error ratio is the specification Zally cannot parse, answered as a rejected request |
| `02-outage.png` | The same rows plus errors, around the outage: Zally failure ratio 45.8%, p95 at 2.08 s while calls wait and retry, and failures by type (`ApiLinterServerNetworkError`) |
| `03-circuit-breaker.png` | The circuit breaker opens, retries rise, and the circuit closes once Zally is back. The logs have the exact times: open 18 s after Zally stopped, closed 25 s after it started again. The chart plots the maximum of each step, so it shows the circuit open up to a step longer |
| `04-trace.png` | One `validate_api_specification` call in Tempo: `POST /mcp` → `tools/call validate_api_specification` → `apilinter.validateSpec` → `POST` to Zally |

Rates on the dashboard are averaged over a window of a few minutes, so a change shows up gradually and fades out the same way.

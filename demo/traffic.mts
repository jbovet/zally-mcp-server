/**
 * Sends a steady mix of MCP traffic to the server, so the Grafana golden
 * signals dashboard has something to show: tool calls (valid specs, a spec
 * with violations, a spec Zally cannot parse), rule lookups and resource
 * reads, from a few clients at once.
 *
 *   node demo/traffic.mts                     # 5 minutes against localhost:3000
 *   node demo/traffic.mts --minutes 10 --url http://localhost:3000/mcp
 *
 * It sends about 60 calls a minute in all (`--rate`): the server limits each
 * client IP to 100 requests a minute by default (RATE_LIMIT_MAX), and a
 * client on the 2025 protocol revisions also sends a few requests of its own
 * when it connects.
 *
 * Needs Node.js 22.18 or later (it runs the TypeScript directly). Stop it
 * with Ctrl+C.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
    Client,
    StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client'

const args = process.argv.slice(2)
const option = (name: string, fallback: string) => {
    const index = args.indexOf(`--${name}`)
    return index === -1 ? fallback : args[index + 1]
}
const url = option('url', 'http://localhost:3000/mcp')
const minutes = Number(option('minutes', '5'))
const concurrency = Number(option('concurrency', '2'))
const ratePerMinute = Number(option('rate', '60'))
/** Average pause between two calls of one client, in ms. */
const pauseMs = (concurrency * 60_000) / ratePerMinute

const demoDir = import.meta.dirname
const brokenSpec = readFileSync(path.join(demoDir, 'library-api.yaml'), 'utf8')
const fixedSpec = readFileSync(
    path.join(demoDir, 'library-api.fixed.yaml'),
    'utf8'
)
// YAML that Zally cannot parse: the server answers it as a rejected request
const unparsableSpec = 'openapi: 3.0.3\ninfo: [title: Library\n'

type Call = { label: string; run: (client: Client) => Promise<unknown> }

const tool =
    (name: string, toolArgs: Record<string, unknown> = {}) =>
    (client: Client) =>
        client.callTool({ name, arguments: toolArgs })

/** What a client does, with how often (relative weights). */
const calls: [number, Call][] = [
    [
        25,
        {
            label: 'score broken spec',
            run: tool('calculate_api_quality_score', { spec: brokenSpec }),
        },
    ],
    [
        20,
        {
            label: 'validate broken spec',
            run: tool('validate_api_specification', { spec: brokenSpec }),
        },
    ],
    [
        15,
        {
            label: 'score fixed spec',
            run: tool('calculate_api_quality_score', { spec: fixedSpec }),
        },
    ],
    [
        5,
        {
            label: 'validate ignoring rules',
            run: tool('validate_api_specification', {
                spec: brokenSpec,
                ignoreRuleCodes: ['218', '219'],
            }),
        },
    ],
    [8, { label: 'list rules', run: tool('list_rules') }],
    [7, { label: 'rule categories', run: tool('get_rule_categories') }],
    [
        8,
        {
            label: 'read rule resource',
            run: (client) =>
                client.readResource({
                    uri: `zally://rules/${['105', '129', '134', '215'][Math.floor(Math.random() * 4)]}`,
                }),
        },
    ],
    [4, { label: 'list resources', run: (client) => client.listResources() }],
    [
        8,
        {
            label: 'validate unparsable spec',
            run: tool('validate_api_specification', { spec: unparsableSpec }),
        },
    ],
]
const totalWeight = calls.reduce((sum, [weight]) => sum + weight, 0)

const pick = (): Call => {
    let roll = Math.random() * totalWeight
    for (const [weight, call] of calls) {
        roll -= weight
        if (roll < 0) return call
    }
    return calls[0][1]
}

const stats = { calls: 0, ok: 0, toolErrors: 0, failed: 0 }
const deadline = Date.now() + minutes * 60_000
let stopping = false
process.once('SIGINT', () => {
    stopping = true
    console.log('\nStopping after the calls in flight...')
})

async function connect(): Promise<Client> {
    const client = new Client({ name: 'traffic-demo', version: '1.0.0' })
    await client.connect(new StreamableHTTPClientTransport(new URL(url)))
    return client
}

/** One simulated client: calls in a loop, reconnecting when it has to. */
async function worker(): Promise<void> {
    let client: Client | undefined
    while (!stopping && Date.now() < deadline) {
        const call = pick()
        stats.calls++
        try {
            client ??= await connect()
            const result = (await call.run(client)) as { isError?: boolean }
            if (result?.isError) stats.toolErrors++
            else stats.ok++
        } catch (error) {
            stats.failed++
            console.log(`  ${call.label}: ${(error as Error).message}`)
            await client?.close().catch(() => undefined)
            client = undefined
            // Back off before reconnecting (server down, or rate limited)
            await new Promise((resolve) => setTimeout(resolve, 5_000))
        }
        // A little irregular, like real clients
        await new Promise((resolve) =>
            setTimeout(resolve, pauseMs * (0.7 + Math.random() * 0.6))
        )
    }
    await client?.close().catch(() => undefined)
}

const report = setInterval(() => {
    console.log(
        `${new Date().toLocaleTimeString()}  calls ${stats.calls}  ok ${stats.ok}  ` +
            `tool errors ${stats.toolErrors}  failed ${stats.failed}`
    )
}, 15_000)

console.log(
    `Sending about ${ratePerMinute} MCP calls a minute to ${url} for ${minutes} min ` +
        `from ${concurrency} clients (Ctrl+C to stop)`
)
await Promise.all(Array.from({ length: concurrency }, () => worker()))
clearInterval(report)
console.log(
    `Done: ${stats.calls} calls, ${stats.ok} ok, ${stats.toolErrors} tool errors ` +
        `(rejected specs, or Zally down), ${stats.failed} failed`
)

import { ChildProcess, spawn } from 'child_process'
import { once } from 'events'
import { createServer } from 'net'
import { AddressInfo } from 'net'
import path from 'path'
import {
    Client,
    StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client'
import {
    getDefaultEnvironment,
    StdioClientTransport,
} from '@modelcontextprotocol/client/stdio'
import {
    CollectedSpan,
    FakeCollector,
    startFakeCollector,
} from './testing/fakeCollector'
import { FakeZally, startFakeZally } from './testing/fakeZally'

// Runs both entry points as real processes (through ts-node) with
// OpenTelemetry exporting to a fake OTLP collector, against a fake Zally.
// The HTTP and Express instrumentations only work outside Jest's module
// loader, so this is where they are tested.
jest.setTimeout(30_000)

const SERVER_KIND = 2
const CLIENT_KIND = 3
const TOOL_SPAN = 'tools/call validate_api_specification'

const entry = (file: string) => [
    '-r',
    'ts-node/register',
    path.join(__dirname, file),
]

const freePort = async () => {
    const server = createServer().listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address() as AddressInfo
    await new Promise((resolve) => server.close(resolve))
    return port
}

const waitFor = async (condition: () => boolean, timeoutMs = 10_000) => {
    const deadline = Date.now() + timeoutMs
    while (!condition()) {
        if (Date.now() > deadline) {
            throw new Error('Timed out waiting for telemetry')
        }
        await new Promise((resolve) => setTimeout(resolve, 50))
    }
}

describe('OpenTelemetry end to end', () => {
    let zally: FakeZally
    let collector: FakeCollector
    let env: Record<string, string>

    beforeEach(async () => {
        zally = await startFakeZally()
        collector = await startFakeCollector()
        env = {
            ...getDefaultEnvironment(),
            APILINTER_URL: zally.url,
            APILINTER_MAX_RETRIES: '0',
            TS_NODE_TRANSPILE_ONLY: 'true',
            OTEL_EXPORTER_OTLP_ENDPOINT: collector.url,
            OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
            OTEL_BSP_SCHEDULE_DELAY: '50',
        }
    })

    afterEach(async () => {
        await zally.close()
        await collector.close()
    })

    const span = (name: string, filter: Partial<CollectedSpan> = {}) => {
        const found = collector.spans.find(
            (s) =>
                s.name === name &&
                Object.entries(filter).every(
                    ([key, value]) => s[key as keyof CollectedSpan] === value
                )
        )
        if (!found) {
            throw new Error(
                `No "${name}" span in: ${collector.spans.map((s) => s.name).join(', ')}`
            )
        }
        return found
    }
    const parentOf = (child: CollectedSpan) =>
        collector.spans.find((s) => s.spanId === child.parentSpanId)

    /** The tool span, its Zally span and the HTTP call, linked in one trace. */
    const expectZallyCallUnder = (tool: CollectedSpan) => {
        const linter = span('apilinter.validateSpec', {
            parentSpanId: tool.spanId,
        })
        expect(linter.attributes).toMatchObject({
            'apilinter.attempts': 1,
            'apilinter.circuit_breaker.state': 'CLOSED',
        })
        const http = span('POST', { parentSpanId: linter.spanId })
        expect(http).toMatchObject({ kind: CLIENT_KIND, traceId: tool.traceId })
        expect(http.attributes['url.full']).toBe(`${zally.url}/api-violations`)

        const zallyRequest = zally.requests.find(
            (r) => r.path === '/api-violations'
        )
        expect(zallyRequest?.headers.traceparent).toBe(
            `00-${tool.traceId}-${http.spanId}-01`
        )
    }

    it('traces HTTP requests from /mcp down to Zally', async () => {
        const port = await freePort()
        const server: ChildProcess = spawn(
            process.execPath,
            entry('server.ts'),
            { env: { ...env, PORT: String(port), NODE_ENV: 'development' } }
        )
        let output = ''
        server.stdout!.on('data', (chunk) => (output += chunk))
        server.stderr!.on('data', (chunk) => (output += chunk))
        await waitFor(() => output.includes('running in Streamable HTTP'))
        const base = `http://127.0.0.1:${port}`

        const client = new Client(
            { name: 'otel-test', version: '1' },
            { versionNegotiation: { mode: 'auto' } }
        )
        await client.connect(
            new StreamableHTTPClientTransport(new URL(`${base}/mcp`))
        )
        await client.callTool({
            name: 'validate_api_specification',
            arguments: { spec: 'openapi: 3.0.0' },
        })
        await client.close()
        expect((await fetch(`${base}/health`)).status).toBe(200)
        expect((await fetch(`${base}/metrics`)).status).toBe(200)

        // SIGTERM flushes telemetry before the process exits.
        server.kill('SIGTERM')
        const [code] = await once(server, 'exit')
        expect(code).toBe(0)

        const tool = span(TOOL_SPAN)
        expect(tool.kind).toBe(SERVER_KIND)
        const handler = parentOf(tool)!
        const httpServer = parentOf(handler)!
        expect(httpServer).toMatchObject({
            name: 'POST /mcp',
            kind: SERVER_KIND,
            traceId: tool.traceId,
        })
        expect(httpServer.attributes).toMatchObject({
            'http.route': '/mcp',
            'http.response.status_code': 200,
        })
        expectZallyCallUnder(tool)

        expect(tool.resource['service.name']).toBe('zally-mcp-server')
        expect(output).toContain('OpenTelemetry enabled')
        expect(output).toContain(`"trace_id":"${tool.traceId}"`)
        // Probes, scrapes and background health checks are not traced.
        expect(
            collector.spans.filter((s) =>
                ['/health', '/metrics'].includes(
                    String(s.attributes['url.path'])
                )
            )
        ).toEqual([])
        expect(
            zally.requests.find((r) => r.path.startsWith('/supported-rules'))
                ?.headers.traceparent
        ).toBeUndefined()
        expect(collector.metrics).toContain('mcp.server.operation.duration')
        expect(collector.metrics).toContain('http.server.request.duration')
        // Saturation: requests in flight and the Node.js runtime
        expect(collector.metrics).toContain('http.server.active_requests')
        expect(collector.metrics).toContain('nodejs.eventloop.utilization')
        expect(collector.metrics).toContain('v8js.memory.heap.used')
    })

    it('traces stdio requests, keeping console exporter output off stdout', async () => {
        const transport = new StdioClientTransport({
            command: process.execPath,
            args: entry('stdio.ts'),
            // The console exporter writes through console.*: it must not
            // reach stdout, which carries the protocol.
            env: { ...env, OTEL_TRACES_EXPORTER: 'otlp,console' },
            stderr: 'pipe',
        })
        let stderr = ''
        transport.stderr!.on('data', (chunk) => (stderr += chunk))
        const client = new Client({ name: 'otel-test', version: '1' })
        await client.connect(transport)

        const result = await client.callTool({
            name: 'validate_api_specification',
            arguments: { spec: 'openapi: 3.0.0' },
        })
        expect(result.isError).toBeFalsy()
        await client.close()

        await waitFor(() =>
            collector.spans.some((s) => s.name === 'apilinter.validateSpec')
        )
        const tool = span(TOOL_SPAN)
        expect(tool).toMatchObject({
            kind: SERVER_KIND,
            parentSpanId: undefined,
        })
        expect(tool.attributes['mcp.protocol.version']).toBe('2025-11-25')
        expectZallyCallUnder(tool)

        expect(stderr).toContain('"openTelemetry":"enabled"')
        expect(stderr).toContain(`"trace_id":"${tool.traceId}"`)
        await waitFor(() => stderr.includes("name: 'apilinter.validateSpec'"))
        // stdio has no /metrics: the runtime metrics are its saturation
        // signal. Closing stdin flushes them.
        await waitFor(() => collector.metrics.has('v8js.memory.heap.used'))
        expect(collector.metrics).toContain('nodejs.eventloop.utilization')
    })
})

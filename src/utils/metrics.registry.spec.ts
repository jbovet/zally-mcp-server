import express from 'express'
import request from 'supertest'
import { z } from 'zod'
import { McpServer } from '@modelcontextprotocol/server'
import { metrics } from '@opentelemetry/api'
import {
    DataPoint,
    Histogram,
    MeterProvider,
    MetricReader,
} from '@opentelemetry/sdk-metrics'
import { CircuitBreakerState } from '../circuitbreaker/circuitBreaker'
import { StreamableHttpController } from '../controllers/streamableHttpController'
import { metricsMiddleware } from '../middleware/metricsMiddleware'
import { closeLocalServers, serveLocal } from '../testing/serveLocal'
import { AppLogger } from './logger'
import { Metrics } from './metrics'

/*
 * Against the real prom-client registry and a real OpenTelemetry meter
 * provider: what Prometheus scrapes and what goes out over OTLP.
 */

/** A reader the test collects from on demand. */
class TestReader extends MetricReader {
    protected async onForceFlush() {}
    protected async onShutdown() {}
}

/** The Prometheus samples of a metric, as `labels value` lines. */
async function samples(name: string): Promise<string[]> {
    const text = await Metrics.getMetrics()
    return text
        .split('\n')
        .filter((line) => line.startsWith(`${name}{`))
        .map((line) => line.slice(name.length))
}

/** The value of a metric without labels. */
async function value(name: string): Promise<number | undefined> {
    const text = await Metrics.getMetrics()
    const line = text.split('\n').find((l) => l.startsWith(`${name} `))
    return line === undefined ? undefined : Number(line.slice(name.length))
}

const waitFor = async (condition: () => Promise<boolean>) => {
    const deadline = Date.now() + 5000
    while (!(await condition())) {
        if (Date.now() > deadline) {
            throw new Error('Timed out')
        }
        await new Promise((resolve) => setTimeout(resolve, 10))
    }
}

const BUCKETS = [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30]

/** The `le` values of a histogram's buckets, +Inf excluded. */
async function bucketBounds(name: string): Promise<number[]> {
    const bounds = (await samples(`${name}_bucket`))
        .map((line) => /le="([^"]+)"/.exec(line)?.[1])
        .filter((le) => le !== undefined && le !== '+Inf')
        .map(Number)
    return [...new Set(bounds)].sort((a, b) => a - b)
}

describe('Metrics (real registry)', () => {
    afterAll(closeLocalServers)

    it('labels HTTP requests by route pattern, and unmatched paths as one', async () => {
        const app = express()
        app.use(metricsMiddleware)
        app.get('/items/:id', (_req, res) => {
            res.send('ok')
        })
        const url = await serveLocal(app)

        for (const path of ['/items/1', '/items/2', '/wp-login.php', '/x?y']) {
            await request(url).get(path)
        }

        const lines = await samples('http_requests_total')
        expect(lines).toContain(
            '{method="GET",route="/items/:id",status_code="200"} 2'
        )
        expect(lines).toContain(
            '{method="GET",route="unmatched",status_code="404"} 2'
        )
        expect(lines.join('\n')).not.toMatch(/items\/1|wp-login|\/x/)
    })

    it('buckets HTTP and tool durations finely around typical validations', async () => {
        Metrics.recordHttpRequest('POST', '/mcp', 200, 80)
        Metrics.recordMcpTool('list_rules', 'success', 30)

        expect(await bucketBounds('http_request_duration_seconds')).toEqual(
            BUCKETS
        )
        expect(await bucketBounds('mcp_tool_duration_seconds')).toEqual(BUCKETS)
        expect(await samples('http_request_duration_seconds_bucket')).toEqual(
            expect.arrayContaining([
                '{le="0.05",method="POST",route="/mcp",status_code="200"} 0',
                '{le="0.1",method="POST",route="/mcp",status_code="200"} 1',
            ])
        )
        expect(await samples('mcp_tool_duration_seconds_bucket')).toEqual(
            expect.arrayContaining([
                '{le="0.025",tool="list_rules",status="success"} 0',
                '{le="0.05",tool="list_rules",status="success"} 1',
            ])
        )
    })

    it('counts rejected tool calls apart from failures', async () => {
        Metrics.recordMcpTool('validate_api_specification', 'rejected', 20)
        Metrics.recordMcpTool('validate_api_specification', 'failure', 3000)

        const lines = await samples('mcp_tool_invocations_total')
        expect(lines).toContain(
            '{tool="validate_api_specification",status="rejected"} 1'
        )
        expect(lines).toContain(
            '{tool="validate_api_specification",status="failure"} 1'
        )
    })

    it('records calls to the API linter, their retries and the circuit state', async () => {
        Metrics.recordApiLinterCall('validateSpec', 'success', 40, 1)
        Metrics.recordApiLinterCall(
            'validateSpec',
            'failure',
            3500,
            4,
            'ApiLinterServerNetworkError'
        )
        Metrics.recordApiLinterCall('listRules', 'failure', 1, 0)
        Metrics.recordCircuitBreakerState(CircuitBreakerState.OPEN)

        const durations = await samples(
            'apilinter_request_duration_seconds_count'
        )
        expect(durations).toEqual(
            expect.arrayContaining([
                '{operation="validateSpec",outcome="success"} 1',
                '{operation="validateSpec",outcome="failure"} 1',
                '{operation="listRules",outcome="failure"} 1',
            ])
        )
        expect(
            await samples('apilinter_request_duration_seconds_bucket')
        ).toEqual(
            expect.arrayContaining([
                '{le="0.05",operation="validateSpec",outcome="success"} 1',
                '{le="0.025",operation="validateSpec",outcome="success"} 0',
            ])
        )
        // Only the retries: the first attempt is not one, and a call the open
        // circuit failed fast made no attempt at all
        expect(await samples('apilinter_retries_total')).toEqual([
            '{operation="validateSpec"} 3',
        ])
        expect(await samples('apilinter_circuit_breaker_state')).toEqual([
            '{state="closed"} 0',
            '{state="open"} 1',
            '{state="half_open"} 0',
        ])
    })

    it('counts each request to /mcp in flight until it ends, once', async () => {
        let release!: () => void
        const released = new Promise<void>((resolve) => (release = resolve))
        const app = express()
        const controller = new StreamableHttpController(
            app,
            () => {
                const server = new McpServer({ name: 'test', version: '1' })
                server.registerTool(
                    'wait',
                    { description: 'Waits', inputSchema: z.object({}) },
                    async () => {
                        await released
                        return { content: [{ type: 'text', text: 'done' }] }
                    }
                )
                return server
            },
            {
                error: jest.fn(),
                warn: jest.fn(),
                debug: jest.fn(),
            } as unknown as AppLogger,
            { allowedOrigins: [] }
        )
        const url = await serveLocal(app)
        const callWait = (signal?: AbortSignal) =>
            fetch(`${url}/mcp`, {
                method: 'POST',
                signal,
                headers: {
                    Accept: 'application/json, text/event-stream',
                    'Content-Type': 'application/json',
                    'MCP-Protocol-Version': '2025-06-18',
                },
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: 1,
                    method: 'tools/call',
                    params: { name: 'wait', arguments: {} },
                }),
            })
        const inFlight = () => value('mcp_requests_in_flight')

        expect(await inFlight()).toBe(0)
        const completed = callWait()
        const abort = new AbortController()
        const aborted = callWait(abort.signal).catch((error) => error)
        await waitFor(async () => (await inFlight()) === 2)

        // A client that disconnects is counted out on 'close'
        abort.abort()
        expect(await aborted).toMatchObject({ name: 'AbortError' })
        await waitFor(async () => (await inFlight()) === 1)

        release()
        expect(await (await completed).text()).toContain('done')
        await waitFor(async () => (await inFlight()) === 0)
        // ...and not again when its handler finishes later
        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(await inFlight()).toBe(0)

        // Requests the checks reject are counted while they last too
        await fetch(`${url}/mcp`, {
            method: 'POST',
            headers: { Origin: 'https://evil.example.com' },
        })
        expect(await inFlight()).toBe(0)
        await controller.close()
    })

    it('no longer exposes metrics nothing records', async () => {
        const text = await Metrics.getMetrics()

        expect(text).not.toContain('mcp_resources')
    })

    describe('over OpenTelemetry', () => {
        let reader: TestReader

        beforeEach(() => {
            reader = new TestReader()
            metrics.setGlobalMeterProvider(
                new MeterProvider({ readers: [reader] })
            )
        })
        afterEach(() => metrics.disable())

        const collected = async () => {
            const { resourceMetrics } = await reader.collect()
            return Object.fromEntries(
                resourceMetrics.scopeMetrics
                    .flatMap((scope) => scope.metrics)
                    .map((metric) => [
                        metric.descriptor.name,
                        metric.dataPoints as DataPoint<unknown>[],
                    ])
            )
        }

        it('exports the same API linter signals', async () => {
            Metrics.recordApiLinterCall(
                'validateSpec',
                'rejected',
                20,
                1,
                'InvalidSpecificationError'
            )
            Metrics.recordApiLinterCall(
                'validateSpec',
                'failure',
                3500,
                4,
                'ApiLinterServerNetworkError'
            )
            Metrics.recordCircuitBreakerState(CircuitBreakerState.HALF_OPEN)

            const exported = await collected()

            const durations = exported['apilinter.request.duration'].map(
                (point) => ({
                    attributes: point.attributes,
                    count: (point.value as Histogram).count,
                })
            )
            expect(durations).toEqual(
                expect.arrayContaining([
                    {
                        attributes: {
                            'apilinter.operation': 'validateSpec',
                            'apilinter.outcome': 'rejected',
                            'error.type': 'InvalidSpecificationError',
                        },
                        count: 1,
                    },
                    {
                        attributes: {
                            'apilinter.operation': 'validateSpec',
                            'apilinter.outcome': 'failure',
                            'error.type': 'ApiLinterServerNetworkError',
                        },
                        count: 1,
                    },
                ])
            )
            expect(
                exported['apilinter.retries'].map((point) => point.value)
            ).toEqual([3])
            expect(
                exported['apilinter.circuit_breaker.state'].map((point) => [
                    point.attributes['apilinter.circuit_breaker.state'],
                    point.value,
                ])
            ).toEqual(
                expect.arrayContaining([
                    ['closed', 0],
                    ['open', 0],
                    ['half_open', 1],
                ])
            )
        })

        it('exports the requests in flight as http.server.active_requests', async () => {
            const endFirst = Metrics.startMcpRequest('POST')
            const endSecond = Metrics.startMcpRequest('post')
            const endOther = Metrics.startMcpRequest('BREW')
            endFirst()
            endFirst()

            const inFlight = (await collected())[
                'http.server.active_requests'
            ].map((point) => [point.attributes, point.value])
            expect(inFlight).toEqual(
                expect.arrayContaining([
                    [
                        { 'http.request.method': 'POST', 'http.route': '/mcp' },
                        1,
                    ],
                    [
                        {
                            'http.request.method': '_OTHER',
                            'http.route': '/mcp',
                        },
                        1,
                    ],
                ])
            )
            endSecond()
            endOther()
            expect(await value('mcp_requests_in_flight')).toBe(0)
        })

        it('starts recording once a meter provider is set, even after a no-op one', async () => {
            metrics.disable()
            Metrics.recordApiLinterCall('listRules', 'success', 5, 1)
            reader = new TestReader()
            metrics.setGlobalMeterProvider(
                new MeterProvider({ readers: [reader] })
            )

            Metrics.recordApiLinterCall('listRules', 'success', 5, 1)

            const [point] = (await collected())['apilinter.request.duration']
            expect((point.value as Histogram).count).toBe(1)
        })
    })
})

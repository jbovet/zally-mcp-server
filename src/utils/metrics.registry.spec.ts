import express from 'express'
import request from 'supertest'
import { metrics } from '@opentelemetry/api'
import {
    DataPoint,
    Histogram,
    MeterProvider,
    MetricReader,
} from '@opentelemetry/sdk-metrics'
import { CircuitBreakerState } from '../circuitbreaker/circuitBreaker'
import { metricsMiddleware } from '../middleware/metricsMiddleware'
import { closeLocalServers, serveLocal } from '../testing/serveLocal'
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

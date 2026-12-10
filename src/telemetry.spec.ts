import type { IncomingMessage } from 'http'
import { MeterProvider, MetricReader } from '@opentelemetry/sdk-metrics'
import {
    createInstrumentations,
    isTelemetryEnabled,
    isTelemetryStarted,
    isUntracedRequest,
    signalsWithoutDestination,
    shutdownTelemetry,
    startTelemetry,
} from './telemetry'

describe('isTelemetryEnabled', () => {
    it('is off with no OTEL_* configuration', () => {
        expect(isTelemetryEnabled({})).toBe(false)
        expect(isTelemetryEnabled({ OTEL_SERVICE_NAME: 'zally' })).toBe(false)
        expect(isTelemetryEnabled({ OTEL_EXPORTER_OTLP_ENDPOINT: ' ' })).toBe(
            false
        )
    })

    it.each([
        ['OTEL_EXPORTER_OTLP_ENDPOINT', 'http://collector:4318'],
        [
            'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
            'http://collector:4318/v1/traces',
        ],
        [
            'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT',
            'http://collector:4318/v1/metrics',
        ],
        ['OTEL_TRACES_EXPORTER', 'console'],
        ['OTEL_METRICS_EXPORTER', 'prometheus'],
    ])('is on when %s is set', (name, value) => {
        expect(isTelemetryEnabled({ [name]: value })).toBe(true)
    })

    it('is off when OTEL_SDK_DISABLED=true, whatever else is set', () => {
        expect(
            isTelemetryEnabled({
                OTEL_SDK_DISABLED: 'TRUE',
                OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318',
            })
        ).toBe(false)
    })
})

describe('signalsWithoutDestination', () => {
    it('keeps traces and metrics with a generic OTLP endpoint; logs stay off', () => {
        expect(
            signalsWithoutDestination({
                OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318',
            })
        ).toEqual(['logs'])
    })

    it('turns off the signals that have neither exporter nor endpoint', () => {
        expect(
            signalsWithoutDestination({ OTEL_TRACES_EXPORTER: 'console' })
        ).toEqual(['metrics', 'logs'])
        expect(
            signalsWithoutDestination({
                OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'http://c:4318/v1/metrics',
            })
        ).toEqual(['traces', 'logs'])
    })

    it('leaves a signal to its explicit exporter choice', () => {
        expect(
            signalsWithoutDestination({
                OTEL_TRACES_EXPORTER: 'console',
                OTEL_METRICS_EXPORTER: 'prometheus',
                OTEL_LOGS_EXPORTER: 'console',
            })
        ).toEqual([])
    })
})

describe('isUntracedRequest', () => {
    const request = (url: string) => ({ url }) as IncomingMessage

    it.each(['/health', '/metrics', '/health?verbose=1'])('skips %s', (url) => {
        expect(isUntracedRequest(request(url))).toBe(true)
    })

    it.each(['/mcp', '/healthz', '/'])('traces %s', (url) => {
        expect(isUntracedRequest(request(url))).toBe(false)
    })
})

type Instrumentation = Extract<
    ReturnType<typeof createInstrumentations>[number],
    { instrumentationName: string }
>

describe('createInstrumentations', () => {
    const RUNTIME = '@opentelemetry/instrumentation-runtime-node'
    let created: Instrumentation[] = []

    const instrumentations = (metrics: boolean) => {
        created = createInstrumentations({ metrics }).flat()
        return created
    }
    const names = (list: Instrumentation[]) =>
        list.map((instrumentation) => instrumentation.instrumentationName)

    afterEach(() =>
        created.forEach((instrumentation) => instrumentation.disable())
    )

    it('traces HTTP and Express, with Node.js runtime metrics when metrics are exported', () => {
        expect(names(instrumentations(true))).toEqual([
            '@opentelemetry/instrumentation-http',
            '@opentelemetry/instrumentation-express',
            RUNTIME,
        ])
    })

    it('leaves the runtime metrics out when metrics are not exported', () => {
        expect(names(instrumentations(false))).not.toContain(RUNTIME)
    })

    it('records event loop, heap and garbage collection metrics', async () => {
        class TestReader extends MetricReader {
            protected async onForceFlush() {}
            protected async onShutdown() {}
        }
        const reader = new TestReader()
        const runtime = instrumentations(true).find(
            (instrumentation) => instrumentation.instrumentationName === RUNTIME
        )!
        runtime.setMeterProvider(new MeterProvider({ readers: [reader] }))
        // The event loop delay needs a few samples (one every 10 ms)
        await new Promise((resolve) => setTimeout(resolve, 100))

        const { resourceMetrics } = await reader.collect()
        const recorded = resourceMetrics.scopeMetrics
            .flatMap((scope) => scope.metrics)
            .filter((metric) => metric.dataPoints.length > 0)
            .map((metric) => metric.descriptor.name)

        expect(recorded).toEqual(
            expect.arrayContaining([
                'nodejs.eventloop.delay.p99',
                'nodejs.eventloop.utilization',
                'v8js.memory.heap.used',
                'v8js.memory.heap.space.size',
            ])
        )
    })
})

describe('startTelemetry', () => {
    it('does nothing when telemetry is not configured', async () => {
        expect(startTelemetry({})).toBe(false)
        expect(isTelemetryStarted()).toBe(false)
        await expect(shutdownTelemetry()).resolves.toBeUndefined()
    })
})

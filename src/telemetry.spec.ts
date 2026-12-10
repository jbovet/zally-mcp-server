import type { IncomingMessage } from 'http'
import {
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

describe('startTelemetry', () => {
    it('does nothing when telemetry is not configured', async () => {
        expect(startTelemetry({})).toBe(false)
        expect(isTelemetryStarted()).toBe(false)
        await expect(shutdownTelemetry()).resolves.toBeUndefined()
    })
})

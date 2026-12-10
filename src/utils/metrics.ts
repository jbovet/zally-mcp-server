import client from 'prom-client'
import {
    Counter as OtelCounter,
    Gauge as OtelGauge,
    Histogram as OtelHistogram,
    MeterProvider,
    metrics as otelMetrics,
} from '@opentelemetry/api'
import { CircuitBreakerState } from '../circuitbreaker/circuitBreaker'

// Create a Registry to register metrics
const register = new client.Registry()

// Add default metrics
client.collectDefaultMetrics({ register })

// HTTP request duration metric
const httpRequestDurationMicroseconds = new client.Histogram({
    name: 'http_request_duration_seconds',
    help: 'Duration of HTTP requests in seconds',
    labelNames: ['method', 'route', 'status_code'],
    buckets: [0.01, 0.05, 0.1, 0.5, 1, 2, 5, 10],
})

// HTTP request counter
const httpRequestCounter = new client.Counter({
    name: 'http_requests_total',
    help: 'Total number of HTTP requests',
    labelNames: ['method', 'route', 'status_code'],
})

// Error counter
const errorCounter = new client.Counter({
    name: 'errors_total',
    help: 'Total number of errors',
    labelNames: ['type'], // 'client', 'server'
})

// MCP Tool invocation metrics
const mcpToolInvocationCounter = new client.Counter({
    name: 'mcp_tool_invocations_total',
    help: 'Total number of MCP tool invocations, by outcome: success, rejected (the request was refused, e.g. an invalid specification) or failure (the server or the API linter failed)',
    labelNames: ['tool', 'status'],
})

// MCP Tool duration metric
const mcpToolDurationMicroseconds = new client.Histogram({
    name: 'mcp_tool_duration_seconds',
    help: 'Duration of MCP tool executions in seconds',
    labelNames: ['tool', 'status'],
    buckets: [0.01, 0.05, 0.1, 0.5, 1, 2, 5, 10, 30],
})

// Use a counter instead of a gauge
const mcpRequestCounter = new client.Counter({
    name: 'mcp_requests_total',
    help: 'Total number of MCP client requests',
    labelNames: ['transport', 'status'],
})

// MCP requests rejected before reaching the MCP handler
const mcpRejectedRequestCounter = new client.Counter({
    name: 'mcp_requests_rejected_total',
    help: 'MCP requests rejected by the security checks, by reason',
    labelNames: ['reason'],
})

/** Why a request to /mcp was rejected before the MCP handler saw it. */
export type RejectionReason = 'invalid_host' | 'invalid_origin' | 'rate_limit'

/**
 * How a request ended: it succeeded, it was refused (an invalid
 * specification, a 4xx from the API linter) or it failed (the API linter is
 * unreachable or erroring, the circuit is open, or a bug).
 */
export type Outcome = 'success' | 'rejected' | 'failure'

// Calls to the API linter (Zally): the dependency every tool relies on.
// Finer buckets than the HTTP ones: a validation usually takes 20-150 ms.
const API_LINTER_BUCKETS = [
    0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30,
]

const apiLinterRequestDuration = new client.Histogram({
    name: 'apilinter_request_duration_seconds',
    help: 'Duration of calls to the API linter (Zally), retries included, by operation and outcome',
    labelNames: ['operation', 'outcome'],
    buckets: API_LINTER_BUCKETS,
})

const apiLinterRetryCounter = new client.Counter({
    name: 'apilinter_retries_total',
    help: 'Attempts of calls to the API linter that were retries',
    labelNames: ['operation'],
})

const apiLinterCircuitState = new client.Gauge({
    name: 'apilinter_circuit_breaker_state',
    help: 'State of the circuit breaker in front of the API linter: 1 for the current state (closed, open, half_open), 0 for the others',
    labelNames: ['state'],
})

const CIRCUIT_STATES = Object.values(CircuitBreakerState)

/** Label value of a circuit breaker state: closed, open, half_open. */
const circuitStateLabel = (state: CircuitBreakerState) => state.toLowerCase()

// Register metrics
register.registerMetric(mcpRejectedRequestCounter)
register.registerMetric(httpRequestDurationMicroseconds)
register.registerMetric(httpRequestCounter)
register.registerMetric(errorCounter)
register.registerMetric(mcpToolInvocationCounter)
register.registerMetric(mcpToolDurationMicroseconds)
register.registerMetric(mcpRequestCounter)
register.registerMetric(apiLinterRequestDuration)
register.registerMetric(apiLinterRetryCounter)
register.registerMetric(apiLinterCircuitState)

/**
 * The same API linter signals as OpenTelemetry instruments, exported over
 * OTLP when telemetry is on (no-ops otherwise). Created again whenever the
 * global meter provider changes, so instruments made before the SDK started
 * do not stay no-ops.
 */
let otel:
    | {
          provider: MeterProvider
          duration: OtelHistogram
          retries: OtelCounter
          circuitState: OtelGauge
      }
    | undefined

function otelInstruments() {
    const provider = otelMetrics.getMeterProvider()
    if (otel?.provider !== provider) {
        const meter = provider.getMeter('zally-mcp-server')
        otel = {
            provider,
            duration: meter.createHistogram('apilinter.request.duration', {
                unit: 's',
                description:
                    'Duration of calls to the API linter (Zally), retries included',
                advice: { explicitBucketBoundaries: API_LINTER_BUCKETS },
            }),
            retries: meter.createCounter('apilinter.retries', {
                unit: '{retry}',
                description:
                    'Attempts of calls to the API linter that were retries',
            }),
            // No unit: with "1", Prometheus would call it a _ratio
            circuitState: meter.createGauge('apilinter.circuit_breaker.state', {
                description:
                    'State of the circuit breaker in front of the API linter: 1 for the current state, 0 for the others',
            }),
        }
    }
    return otel
}

// Export metrics service
export const Metrics = {
    // Get metrics in Prometheus format
    getMetrics: async () => {
        return register.metrics()
    },

    // Reset metrics
    resetMetrics: async () => {
        register.clear()
        client.collectDefaultMetrics({ register })
    },

    // Record HTTP request
    recordHttpRequest: (
        method: string,
        route: string,
        statusCode: number,
        durationMs: number
    ) => {
        httpRequestCounter.inc({ method, route, status_code: statusCode })
        httpRequestDurationMicroseconds.observe(
            { method, route, status_code: statusCode },
            durationMs / 1000 // Convert to seconds
        )
    },

    // Record error
    recordError: (type: 'client' | 'server') => {
        errorCounter.inc({ type })
    },

    /** Records one MCP tool call and how it ended. */
    recordMcpTool: (tool: string, status: Outcome, durationMs: number) => {
        mcpToolInvocationCounter.inc({ tool, status })
        mcpToolDurationMicroseconds.observe(
            { tool, status },
            durationMs / 1000 // Convert to seconds
        )
    },

    // Record MCP request
    recordMcpRequest: (transport: string, status: 'success' | 'error') => {
        mcpRequestCounter.inc({ transport, status })
    },

    // Record an MCP request rejected by a security check
    recordRejectedRequest: (reason: RejectionReason) => {
        mcpRejectedRequestCounter.inc({ reason })
    },

    /**
     * Records one call to the API linter, from the first attempt to the last
     * retry (or the circuit breaker failing it fast).
     * @param attempts - HTTP attempts made; 0 when the circuit was open
     * @param errorType - Error class of a call that did not succeed
     */
    recordApiLinterCall: (
        operation: string,
        outcome: Outcome,
        durationMs: number,
        attempts: number,
        errorType?: string
    ) => {
        const seconds = durationMs / 1000
        const retries = Math.max(0, attempts - 1)
        apiLinterRequestDuration.observe({ operation, outcome }, seconds)
        if (retries > 0) apiLinterRetryCounter.inc({ operation }, retries)

        const instruments = otelInstruments()
        instruments.duration.record(seconds, {
            'apilinter.operation': operation,
            'apilinter.outcome': outcome,
            ...(errorType ? { 'error.type': errorType } : {}),
        })
        if (retries > 0) {
            instruments.retries.add(retries, {
                'apilinter.operation': operation,
            })
        }
    },

    /** Records the state the circuit breaker in front of the API linter is in. */
    recordCircuitBreakerState: (state: CircuitBreakerState) => {
        const { circuitState } = otelInstruments()
        for (const candidate of CIRCUIT_STATES) {
            const value = candidate === state ? 1 : 0
            const label = circuitStateLabel(candidate)
            apiLinterCircuitState.set({ state: label }, value)
            circuitState.record(value, {
                'apilinter.circuit_breaker.state': label,
            })
        }
    },
}

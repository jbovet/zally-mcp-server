import client from 'prom-client'
import {
    Counter as OtelCounter,
    Gauge as OtelGauge,
    Histogram as OtelHistogram,
    MeterProvider,
    metrics as otelMetrics,
    UpDownCounter as OtelUpDownCounter,
} from '@opentelemetry/api'
import { CircuitBreakerState } from '../circuitbreaker/circuitBreaker'

// Create a Registry to register metrics
const register = new client.Registry()

// Add default metrics
client.collectDefaultMetrics({ register })

/**
 * Buckets of every duration histogram, in seconds. Fine around 20-150 ms,
 * where most validations land, up to the 30 s a call with retries can take.
 */
const DURATION_BUCKETS = [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30]

// HTTP request duration metric
const httpRequestDurationSeconds = new client.Histogram({
    name: 'http_request_duration_seconds',
    help: 'Duration of HTTP requests in seconds',
    labelNames: ['method', 'route', 'status_code'],
    buckets: DURATION_BUCKETS,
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
    help: 'Total number of MCP tool invocations, by outcome: success, rejected (the request was refused, e.g. an invalid specification), failure (the server or the API linter failed) or cancelled (the client gave up, or the server aborted it on shutdown)',
    labelNames: ['tool', 'status'],
})

// MCP Tool duration metric
const mcpToolDurationSeconds = new client.Histogram({
    name: 'mcp_tool_duration_seconds',
    help: 'Duration of MCP tool executions in seconds',
    labelNames: ['tool', 'status'],
    buckets: DURATION_BUCKETS,
})

// Use a counter instead of a gauge
const mcpRequestCounter = new client.Counter({
    name: 'mcp_requests_total',
    help: 'Total number of MCP client requests',
    labelNames: ['transport', 'status'],
})

// MCP requests being served right now: saturation of the HTTP transport
const mcpRequestsInFlight = new client.Gauge({
    name: 'mcp_requests_in_flight',
    help: 'MCP requests over HTTP (/mcp) being served right now',
})

/** Route the in-flight requests are counted on. */
const MCP_ROUTE = '/mcp'

/** HTTP methods OpenTelemetry names as they are; any other is _OTHER. */
const KNOWN_HTTP_METHODS = new Set([
    'CONNECT',
    'DELETE',
    'GET',
    'HEAD',
    'OPTIONS',
    'PATCH',
    'POST',
    'PUT',
    'TRACE',
])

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
 * specification, a 4xx from the API linter), it failed (the API linter is
 * unreachable or erroring, the circuit is open, or a bug) or it was
 * cancelled (the MCP client disconnected or cancelled the request, or the
 * server aborted it on shutdown: no verdict on the API linter).
 */
export type Outcome = 'success' | 'rejected' | 'failure' | 'cancelled'

// Calls to the API linter (Zally): the dependency every tool relies on.
const apiLinterRequestDuration = new client.Histogram({
    name: 'apilinter_request_duration_seconds',
    help: 'Duration of calls to the API linter (Zally), retries included, by operation and outcome',
    labelNames: ['operation', 'outcome'],
    buckets: DURATION_BUCKETS,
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
register.registerMetric(httpRequestDurationSeconds)
register.registerMetric(httpRequestCounter)
register.registerMetric(errorCounter)
register.registerMetric(mcpToolInvocationCounter)
register.registerMetric(mcpToolDurationSeconds)
register.registerMetric(mcpRequestCounter)
register.registerMetric(mcpRequestsInFlight)
register.registerMetric(apiLinterRequestDuration)
register.registerMetric(apiLinterRetryCounter)
register.registerMetric(apiLinterCircuitState)

/**
 * The API linter signals and the in-flight requests as OpenTelemetry
 * instruments, exported over OTLP when telemetry is on (no-ops otherwise).
 * Created again whenever the global meter provider changes, so instruments
 * made before the SDK started do not stay no-ops.
 */
let otel:
    | {
          provider: MeterProvider
          duration: OtelHistogram
          retries: OtelCounter
          circuitState: OtelGauge
          activeRequests: OtelUpDownCounter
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
                advice: { explicitBucketBoundaries: DURATION_BUCKETS },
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
            // The semantic conventions' name; the HTTP instrumentation does
            // not record it
            activeRequests: meter.createUpDownCounter(
                'http.server.active_requests',
                {
                    unit: '{request}',
                    description:
                        'MCP requests over HTTP (/mcp) being served right now',
                }
            ),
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
        httpRequestDurationSeconds.observe(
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
        mcpToolDurationSeconds.observe(
            { tool, status },
            durationMs / 1000 // Convert to seconds
        )
    },

    // Record MCP request
    recordMcpRequest: (transport: string, status: 'success' | 'error') => {
        mcpRequestCounter.inc({ transport, status })
    },

    /**
     * Counts a request to /mcp as in flight until the returned function is
     * called. Call it on both `finish` and `close`: only the first call
     * counts, so a request is never counted out twice.
     * @param method - HTTP method of the request
     * @returns Ends the request
     */
    startMcpRequest: (method: string): (() => void) => {
        const upperCase = method.toUpperCase()
        const attributes = {
            'http.request.method': KNOWN_HTTP_METHODS.has(upperCase)
                ? upperCase
                : '_OTHER',
            'http.route': MCP_ROUTE,
        }
        // The instrument the request was counted in, even if the meter
        // provider changes before it ends
        const { activeRequests } = otelInstruments()
        mcpRequestsInFlight.inc()
        activeRequests.add(1, attributes)

        let ended = false
        return () => {
            if (ended) return
            ended = true
            mcpRequestsInFlight.dec()
            activeRequests.add(-1, attributes)
        }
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

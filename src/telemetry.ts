import type { IncomingMessage } from 'http'
import { NodeSDK, NodeSDKConfiguration } from '@opentelemetry/sdk-node'
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http'
import {
    ExpressInstrumentation,
    ExpressLayerType,
} from '@opentelemetry/instrumentation-express'
import { RuntimeNodeInstrumentation } from '@opentelemetry/instrumentation-runtime-node'

type Env = NodeJS.ProcessEnv

/** Default `service.name`, unless OTEL_SERVICE_NAME or OTEL_RESOURCE_ATTRIBUTES set one. */
export const DEFAULT_SERVICE_NAME = 'zally-mcp-server'

/**
 * Variables that turn telemetry on: an OTLP endpoint, or an explicit
 * exporter choice (e.g. OTEL_TRACES_EXPORTER=console).
 */
const ENABLING_VARIABLES = [
    'OTEL_EXPORTER_OTLP_ENDPOINT',
    'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
    'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT',
    'OTEL_TRACES_EXPORTER',
    'OTEL_METRICS_EXPORTER',
]

export type Signal = 'traces' | 'metrics' | 'logs'

const SIGNAL_VARIABLES: Record<Signal, { exporter: string; endpoint: string }> =
    {
        traces: {
            exporter: 'OTEL_TRACES_EXPORTER',
            endpoint: 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
        },
        metrics: {
            exporter: 'OTEL_METRICS_EXPORTER',
            endpoint: 'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT',
        },
        logs: {
            exporter: 'OTEL_LOGS_EXPORTER',
            endpoint: 'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT',
        },
    }

/** Probes and scrapes: frequent, uninteresting, and they would flood traces. */
const UNTRACED_PATHS = new Set(['/health', '/metrics'])

/**
 * Whether the OpenTelemetry SDK should start. Off unless an endpoint or an
 * exporter is configured, so nothing tries to reach a collector by default;
 * OTEL_SDK_DISABLED=true always wins.
 */
export function isTelemetryEnabled(env: Env = process.env): boolean {
    if (env.OTEL_SDK_DISABLED?.trim().toLowerCase() === 'true') {
        return false
    }
    return ENABLING_VARIABLES.some((name) => Boolean(env[name]?.trim()))
}

/**
 * Signals with nowhere to go: no exporter chosen and no OTLP endpoint for
 * them. The SDK would default those to OTLP on localhost:4318 and fail
 * quietly in the background (e.g. metrics with OTEL_TRACES_EXPORTER=console
 * alone), so they are turned off. Logs are off unless OTEL_LOGS_EXPORTER is
 * set: the server logs through winston, not the OpenTelemetry logs API.
 */
export function signalsWithoutDestination(env: Env = process.env): Signal[] {
    const has = (name: string) => Boolean(env[name]?.trim())
    return (Object.keys(SIGNAL_VARIABLES) as Signal[]).filter((signal) => {
        const { exporter, endpoint } = SIGNAL_VARIABLES[signal]
        if (has(exporter)) {
            return false
        }
        return (
            signal === 'logs' ||
            !(has(endpoint) || has('OTEL_EXPORTER_OTLP_ENDPOINT'))
        )
    })
}

/** Incoming requests that get no span: /health and /metrics. */
export function isUntracedRequest(request: IncomingMessage): boolean {
    const path = (request.url ?? '').split('?')[0]
    return UNTRACED_PATHS.has(path)
}

/**
 * The instrumentations, fixed:
 * - HTTP: server spans for /mcp and client spans for the calls to Zally
 *   (which also carry `traceparent`). Outgoing calls are traced only inside
 *   a trace, so background health checks do not start traces of their own.
 * - Express: names server spans by route (`POST /mcp`); middleware layers are
 *   skipped.
 * - Node.js runtime, when metrics are exported: event loop delay and
 *   utilization, heap and garbage collection (`nodejs.*`, `v8js.*`). The
 *   saturation signals of OTLP-only deployments and of stdio, which has no
 *   /metrics endpoint.
 * The MCP spans and the `mcp.server.operation.duration` metric come from the
 * MCP SDK itself (`openTelemetry: true` in McpService).
 */
export function createInstrumentations({
    metrics,
}: {
    /** Whether metrics are exported. */
    metrics: boolean
}): NodeSDKConfiguration['instrumentations'] {
    return [
        new HttpInstrumentation({
            ignoreIncomingRequestHook: isUntracedRequest,
            requireParentforOutgoingSpans: true,
        }),
        new ExpressInstrumentation({
            ignoreLayersType: [
                ExpressLayerType.MIDDLEWARE,
                ExpressLayerType.ROUTER,
            ],
        }),
        ...(metrics ? [new RuntimeNodeInstrumentation()] : []),
    ]
}

/**
 * Builds the SDK. Exporters, sampler, propagators and resource come from the
 * standard OTEL_* variables; the instrumentations from
 * {@link createInstrumentations}.
 */
export function createTelemetrySdk(env: Env = process.env): NodeSDK {
    const serviceNameSet =
        Boolean(env.OTEL_SERVICE_NAME) ||
        /(^|,)\s*service\.name=/.test(env.OTEL_RESOURCE_ATTRIBUTES ?? '')

    const off = signalsWithoutDestination(env)

    return new NodeSDK({
        ...(serviceNameSet ? {} : { serviceName: DEFAULT_SERVICE_NAME }),
        ...(off.includes('traces') ? { spanProcessors: [] } : {}),
        ...(off.includes('metrics') ? { metricReaders: [] } : {}),
        ...(off.includes('logs') ? { logRecordProcessors: [] } : {}),
        instrumentations: createInstrumentations({
            metrics: !off.includes('metrics'),
        }),
    })
}

let sdk: NodeSDK | undefined

/**
 * Starts the SDK when it is enabled. It must run before `http` and `express`
 * are first required, so entry points load it through `./instrument`.
 * Failing to start never stops the server.
 * @returns Whether telemetry is running
 */
export function startTelemetry(env: Env = process.env): boolean {
    if (sdk || !isTelemetryEnabled(env)) {
        return Boolean(sdk)
    }
    try {
        const instance = createTelemetrySdk(env)
        instance.start()
        sdk = instance
    } catch (error) {
        // The logger is not initialized yet; stderr is safe for both transports.
        console.error(
            'OpenTelemetry failed to start; continuing without it',
            error
        )
    }
    return Boolean(sdk)
}

/** Whether `startTelemetry` started the SDK. */
export function isTelemetryStarted(): boolean {
    return Boolean(sdk)
}

/**
 * Flushes and stops the SDK, waiting at most `timeoutMs` so an unreachable
 * collector cannot hold up shutdown.
 */
export async function shutdownTelemetry(timeoutMs = 5000): Promise<void> {
    const instance = sdk
    if (!instance) {
        return
    }
    sdk = undefined
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
        instance
            .shutdown()
            .catch((error) =>
                console.error('OpenTelemetry shutdown failed', error)
            ),
        new Promise<void>((resolve) => {
            timer = setTimeout(resolve, timeoutMs)
            timer.unref()
        }),
    ])
    clearTimeout(timer)
}

import { Attributes, Span, SpanStatusCode, trace } from '@opentelemetry/api'

/** Tracer for the server's own spans. No-op until an SDK is registered. */
export const tracer = trace.getTracer('zally-mcp-server')

/**
 * Runs `fn` in a child span of the active span, ending it when `fn` settles
 * and marking it as failed (with `error.type`) when `fn` throws.
 *
 * With no active span (background work such as health checks) `fn` runs
 * untraced and gets no span, so it does not start traces of its own.
 */
export async function withSpan<T>(
    name: string,
    attributes: Attributes,
    fn: (span?: Span) => Promise<T>
): Promise<T> {
    if (!trace.getActiveSpan()) {
        return fn()
    }
    return tracer.startActiveSpan(name, { attributes }, async (span) => {
        try {
            return await fn(span)
        } catch (error) {
            span.setStatus({
                code: SpanStatusCode.ERROR,
                message: error instanceof Error ? error.message : String(error),
            })
            span.setAttribute(
                'error.type',
                error instanceof Error ? error.name : '_OTHER'
            )
            throw error
        } finally {
            span.end()
        }
    })
}

/** IDs of the active span, for log correlation; empty outside a trace. */
export function activeTraceContext(): {
    trace_id?: string
    span_id?: string
} {
    const spanContext = trace.getActiveSpan()?.spanContext()
    if (!spanContext || !trace.isSpanContextValid(spanContext)) {
        return {}
    }
    return { trace_id: spanContext.traceId, span_id: spanContext.spanId }
}

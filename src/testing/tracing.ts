import { context, propagation, trace } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { W3CTraceContextPropagator } from '@opentelemetry/core'
import {
    InMemorySpanExporter,
    SimpleSpanProcessor,
    TracerProvider,
} from '@opentelemetry/sdk-trace'

export interface TestTracing {
    exporter: InMemorySpanExporter
    /** Unregisters everything, so later tests run untraced. */
    stop(): Promise<void>
}

/**
 * Registers a tracer provider that keeps finished spans in memory, with the
 * async context manager the Node SDK uses, so spans nest as in production.
 * Jest gives each test file its own globals, so this does not leak across
 * files.
 */
export function startTestTracing(): TestTracing {
    const exporter = new InMemorySpanExporter()
    const provider = new TracerProvider({
        spanProcessors: [new SimpleSpanProcessor({ exporter })],
    })
    trace.setGlobalTracerProvider(provider)
    context.setGlobalContextManager(
        new AsyncLocalStorageContextManager().enable()
    )
    propagation.setGlobalPropagator(new W3CTraceContextPropagator())

    return {
        exporter,
        stop: async () => {
            await provider.shutdown()
            trace.disable()
            context.disable()
            propagation.disable()
        },
    }
}

import { SpanStatusCode, trace } from '@opentelemetry/api'
import { startTestTracing, TestTracing } from '../testing/tracing'
import { activeTraceContext, tracer, withSpan } from './tracing'

describe('tracing helpers', () => {
    let tracing: TestTracing

    beforeAll(() => {
        tracing = startTestTracing()
    })
    afterAll(() => tracing.stop())
    beforeEach(() => tracing.exporter.reset())

    const inParent = <T>(fn: () => Promise<T>) =>
        tracer.startActiveSpan('parent', async (parent) => {
            try {
                return await fn()
            } finally {
                parent.end()
            }
        })

    describe('withSpan', () => {
        it('runs untraced, with no span, outside a trace', async () => {
            const fn = jest.fn().mockResolvedValue('ok')

            await expect(withSpan('child', {}, fn)).resolves.toBe('ok')

            expect(fn).toHaveBeenCalledWith()
            expect(tracing.exporter.getFinishedSpans()).toEqual([])
        })

        it('creates an active child span of the active span', async () => {
            let active: string | undefined

            await inParent(() =>
                withSpan('child', { 'a.b': 1 }, async (span) => {
                    span?.setAttribute('c', 'd')
                    active = trace.getActiveSpan()?.spanContext().spanId
                })
            )

            const [child, parent] = tracing.exporter.getFinishedSpans()
            expect(child.name).toBe('child')
            expect(child.parentSpanContext?.spanId).toBe(
                parent.spanContext().spanId
            )
            expect(child.attributes).toEqual({ 'a.b': 1, c: 'd' })
            expect(child.status.code).toBe(SpanStatusCode.UNSET)
            expect(active).toBe(child.spanContext().spanId)
        })

        it('marks the span as failed and rethrows', async () => {
            class ZallyDown extends Error {
                name = 'ZallyDown'
            }

            await expect(
                inParent(() =>
                    withSpan('child', {}, async () => {
                        throw new ZallyDown('no route to host')
                    })
                )
            ).rejects.toThrow('no route to host')

            const [child] = tracing.exporter.getFinishedSpans()
            expect(child.status).toEqual({
                code: SpanStatusCode.ERROR,
                message: 'no route to host',
            })
            expect(child.attributes['error.type']).toBe('ZallyDown')
        })
    })

    describe('activeTraceContext', () => {
        it('is empty outside a trace', () => {
            expect(activeTraceContext()).toEqual({})
        })

        it('returns the IDs of the active span', async () => {
            const ids = await inParent(async () => ({
                logged: activeTraceContext(),
                expected: trace.getActiveSpan()!.spanContext(),
            }))

            expect(ids.logged).toEqual({
                trace_id: ids.expected.traceId,
                span_id: ids.expected.spanId,
            })
        })
    })
})

import winston from 'winston'
import {
    consoleLogFormat,
    createLogger,
    formatMeta,
    traceContextFormat,
} from './logger'
import { tracer } from './tracing'
import { startTestTracing } from '../testing/tracing'
import { Config } from '../config/config'

const MESSAGE = Symbol.for('message')
const LEVEL = Symbol.for('level')

describe('formatMeta', () => {
    it('serializes metadata as JSON', () => {
        expect(formatMeta({ requestId: 'abc', count: 2 })).toBe(
            '{"requestId":"abc","count":2}'
        )
    })

    it('keeps the name and message of errors', () => {
        expect(formatMeta({ error: new TypeError('boom') })).toBe(
            '{"error":{"name":"TypeError","message":"boom"}}'
        )
    })

    it('does not throw on values JSON cannot represent', () => {
        const circular: Record<string, unknown> = { a: 1 }
        circular.self = circular

        expect(formatMeta({ circular })).toContain('[Circular')
        expect(formatMeta({ big: BigInt(1) })).toContain('1n')
    })
})

describe('consoleLogFormat', () => {
    // A logger registers the level colors; this test uses the format alone.
    beforeAll(() => winston.addColors(winston.config.npm.colors))

    const render = (info: Record<string, unknown>) =>
        String(
            (
                consoleLogFormat.transform({
                    // winston sets both; colorize looks the color up by LEVEL
                    level: 'info',
                    [LEVEL]: 'info',
                    message: 'hello',
                    ...info,
                }) as Record<symbol, unknown>
            )[MESSAGE]
            // eslint-disable-next-line no-control-regex
        ).replace(/\u001b\[[0-9;]*m/g, '')

    it('appends metadata, without the default service field', () => {
        expect(render({ service: 'api-linter-mcp', requestId: 'r-1' })).toMatch(
            / info: hello \{"requestId":"r-1"\}$/
        )
    })

    it('prints only the message when there is no metadata', () => {
        expect(render({ service: 'api-linter-mcp' })).toMatch(/ info: hello$/)
    })
})

describe('createLogger', () => {
    const config = {
        environment: 'development',
        logging: { level: 'info' },
    } as Config

    it('writes to stdout by default', () => {
        const [transport] = createLogger(config).transports as unknown as {
            stderrLevels: Record<string, unknown>
        }[]

        expect(Object.keys(transport.stderrLevels)).toEqual([])
    })

    it('writes every level to stderr, uncolored, in stderr mode', () => {
        const logger = createLogger(config, { stderr: true })
        const [transport] = logger.transports as unknown as {
            stderrLevels: Record<string, unknown>
        }[]
        const info = logger.format.transform({
            level: 'info',
            [Symbol.for('level')]: 'info',
            message: 'hello',
        }) as Record<symbol, string>

        expect(Object.keys(transport.stderrLevels).sort()).toEqual(
            Object.keys(winston.config.npm.levels).sort()
        )
        expect(info[MESSAGE]).toMatch(/ info: hello$/)
        // eslint-disable-next-line no-control-regex
        expect(info[MESSAGE]).not.toMatch(/\u001b\[/)
    })
})

describe('traceContextFormat', () => {
    const format = traceContextFormat()
    const entry = () => ({ level: 'info', message: 'hi' })

    it('adds nothing outside a trace', () => {
        expect(format.transform(entry())).toEqual(entry())
    })

    it('adds the trace and span IDs of the active span', async () => {
        const tracing = startTestTracing()
        try {
            const { logged, spanContext } = tracer.startActiveSpan(
                'request',
                (span) => {
                    span.end()
                    return {
                        logged: format.transform(entry()),
                        spanContext: span.spanContext(),
                    }
                }
            )

            expect(logged).toEqual({
                ...entry(),
                trace_id: spanContext.traceId,
                span_id: spanContext.spanId,
            })
        } finally {
            await tracing.stop()
        }
    })
})

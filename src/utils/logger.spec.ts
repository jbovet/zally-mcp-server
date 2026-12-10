import { Writable } from 'stream'
import winston from 'winston'
import {
    consoleLogFormat,
    createLogger,
    formatMeta,
    jsonLogFormat,
    serializeError,
    traceContextFormat,
} from './logger'
import { ApiLinterServerApiError } from './errors'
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

describe('serializeError', () => {
    it('keeps the name, message and stack, which are not enumerable', () => {
        const error = new TypeError('boom')

        expect(serializeError(error)).toEqual({
            name: 'TypeError',
            message: 'boom',
            stack: error.stack,
        })
    })

    it('keeps the own fields of the error', () => {
        const error = new ApiLinterServerApiError('Zally failed', 503)

        expect(serializeError(error)).toMatchObject({
            name: 'ApiLinterServerApiError',
            message: 'Zally failed',
            statusCode: 503,
            stack: expect.stringContaining('Zally failed'),
        })
    })

    it('keeps the cause', () => {
        const cause = new Error('socket hang up')
        const error = new Error('request failed', { cause })

        expect(serializeError(error).cause).toBe(cause)
    })
})

describe('jsonLogFormat', () => {
    const render = (info: Record<string, unknown>) =>
        JSON.parse(
            String(
                (
                    jsonLogFormat.transform({
                        level: 'error',
                        [LEVEL]: 'error',
                        message: 'failed',
                        ...info,
                    }) as Record<symbol, unknown>
                )[MESSAGE]
            )
        )

    it('expands errors nested anywhere in the metadata', () => {
        const logged = render({
            error: new ApiLinterServerApiError('Zally returned 503', 503),
            context: { attempts: [new RangeError('too many')] },
        })

        expect(logged.error).toMatchObject({
            name: 'ApiLinterServerApiError',
            message: 'Zally returned 503',
            statusCode: 503,
            stack: expect.stringContaining('Zally returned 503'),
        })
        expect(logged.context.attempts[0]).toMatchObject({
            name: 'RangeError',
            message: 'too many',
        })
    })

    it('expands the cause of an error', () => {
        const logged = render({
            error: new Error('request failed', {
                cause: new Error('socket hang up'),
            }),
        })

        expect(logged.error.cause).toMatchObject({
            name: 'Error',
            message: 'socket hang up',
            stack: expect.any(String),
        })
    })

    it('expands an error that appears twice in full both times', () => {
        const error = new Error('twice')

        const logged = render({ first: error, second: { error } })

        expect(logged.first.message).toBe('twice')
        expect(logged.second.error.message).toBe('twice')
    })

    it('does not throw on circular errors or BigInt', () => {
        const error = new Error('loop') as Error & { self?: unknown }
        error.self = error

        const logged = render({ error, big: BigInt(1) })

        expect(logged.error.message).toBe('loop')
        expect(logged.error.self).toBe('[Circular]')
        expect(logged.big).toBe('1')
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

    describe('in production', () => {
        const capture = () => {
            const logger = createLogger({
                ...config,
                environment: 'production',
            })
            const lines: string[] = []
            logger.clear().add(
                new winston.transports.Stream({
                    stream: new Writable({
                        write(chunk, _encoding, callback) {
                            lines.push(String(chunk))
                            callback()
                        },
                    }),
                })
            )
            const logged = async () => {
                await new Promise((resolve) => setImmediate(resolve))
                return lines.map((line) => JSON.parse(line))
            }
            return { logger, logged }
        }

        it('logs the message and stack of an error passed in metadata', async () => {
            const { logger, logged } = capture()
            const error = new ApiLinterServerApiError('Zally returned 503', 503)

            logger.error('Error validating specification', { error })

            const [line] = await logged()
            expect(line).toMatchObject({
                level: 'error',
                message: 'Error validating specification',
                service: 'api-linter-mcp',
                error: {
                    name: 'ApiLinterServerApiError',
                    message: 'Zally returned 503',
                    statusCode: 503,
                    stack: expect.stringContaining('Zally returned 503'),
                },
            })
        })

        it('logs the message of a plain error passed in metadata', async () => {
            const { logger, logged } = capture()

            logger.warn('Initial health check failed, continuing startup', {
                error: new Error('Initial health check timed out after 5000ms'),
            })

            const [line] = await logged()
            expect(line.error).toMatchObject({
                name: 'Error',
                message: 'Initial health check timed out after 5000ms',
                stack: expect.any(String),
            })
        })

        it('still appends the message and stack of an error passed alone', async () => {
            const { logger, logged } = capture()

            logger.error('Error starting server:', new Error('port in use'))

            const [line] = await logged()
            expect(line.message).toBe('Error starting server: port in use')
            expect(line.stack).toContain('port in use')
        })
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

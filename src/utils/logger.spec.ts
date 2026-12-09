import winston from 'winston'
import { consoleLogFormat, formatMeta } from './logger'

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

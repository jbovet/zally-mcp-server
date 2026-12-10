import { readInteger, readList, readTrustProxy } from './config'

describe('config readers', () => {
    describe('readInteger', () => {
        it('returns the default when the variable is unset or blank', () => {
            expect(readInteger({}, 'N', 7)).toBe(7)
            expect(readInteger({ N: '  ' }, 'N', 7)).toBe(7)
        })

        it('parses integers, ignoring surrounding spaces', () => {
            expect(readInteger({ N: ' 42 ' }, 'N', 7)).toBe(42)
            expect(readInteger({ N: '0' }, 'N', 7)).toBe(0)
        })

        it.each(['abc', '-1', '1.5', '10ms', '1e3', '99999999999999999999'])(
            'rejects %p',
            (raw) => {
                expect(() => readInteger({ N: raw }, 'N', 7)).toThrow(
                    `Invalid value for N: "${raw}"`
                )
            }
        )

        it('rejects values under the minimum', () => {
            expect(() => readInteger({ N: '0' }, 'N', 7, 1)).toThrow(
                'expected an integer >= 1'
            )
            expect(readInteger({ N: '1' }, 'N', 7, 1)).toBe(1)
        })
    })

    describe('readList', () => {
        it('returns the default when the variable is unset or blank', () => {
            expect(readList({}, 'L', ['a'])).toEqual(['a'])
            expect(readList({ L: ' ' }, 'L', ['a'])).toEqual(['a'])
        })

        it('splits on commas, trims and drops empty entries', () => {
            expect(readList({ L: ' a, b ,,c, ' }, 'L', [])).toEqual([
                'a',
                'b',
                'c',
            ])
        })
    })

    describe('readTrustProxy', () => {
        it.each([
            [undefined, false],
            ['', false],
            ['false', false],
            ['true', true],
            ['2', 2],
            ['loopback, 10.0.0.0/8', 'loopback, 10.0.0.0/8'],
        ])('maps %p to %p', (raw, expected) => {
            expect(readTrustProxy({ TRUST_PROXY: raw })).toEqual(expected)
        })
    })
})

describe('config', () => {
    const loadWith = (env: NodeJS.ProcessEnv) => {
        const saved = process.env
        process.env = { ...saved, ...env }
        try {
            let loaded!: typeof import('./config').config
            jest.isolateModules(() => {
                // isolateModules needs a synchronous require: a fresh module
                // instance reads the environment set above
                // eslint-disable-next-line @typescript-eslint/no-require-imports
                loaded = require('./config').config
            })
            return loaded
        } finally {
            process.env = saved
        }
    }

    it('uses secure defaults', () => {
        const config = loadWith({
            ALLOWED_HOSTS: undefined,
            RATE_LIMIT_MAX: undefined,
            METRICS_TOKEN: undefined,
            TRUST_PROXY: undefined,
        })

        expect(config.allowedHosts).toEqual(['localhost', '127.0.0.1', '[::1]'])
        expect(config.rateLimit).toEqual({ windowMs: 60_000, max: 100 })
        expect(config.trustProxy).toBe(false)
        expect(config.maxRequestBodySize).toBe(4 * 1024 * 1024)
        expect(config.metrics.token).toBeUndefined()
    })

    it('caches the rule set for 5 minutes unless RULES_CACHE_TTL_MS says otherwise', () => {
        expect(
            loadWith({ RULES_CACHE_TTL_MS: undefined }).rulesCacheTtlMs
        ).toBe(300_000)
        expect(loadWith({ RULES_CACHE_TTL_MS: '0' }).rulesCacheTtlMs).toBe(0)
    })

    it('bounds the health check request by 2 s unless HEALTH_CHECK_REQUEST_TIMEOUT says otherwise', () => {
        expect(
            loadWith({ HEALTH_CHECK_REQUEST_TIMEOUT: undefined }).healthCheck
                .requestTimeoutMs
        ).toBe(2000)
        expect(
            loadWith({ HEALTH_CHECK_REQUEST_TIMEOUT: '500' }).healthCheck
                .requestTimeoutMs
        ).toBe(500)
        expect(() => loadWith({ HEALTH_CHECK_REQUEST_TIMEOUT: '0' })).toThrow(
            'Invalid value for HEALTH_CHECK_REQUEST_TIMEOUT'
        )
    })

    it('trims METRICS_TOKEN and treats a blank one as unset', () => {
        expect(loadWith({ METRICS_TOKEN: ' tok ' }).metrics.token).toBe('tok')
        expect(loadWith({ METRICS_TOKEN: '   ' }).metrics.token).toBeUndefined()
    })

    it('fails on an invalid rate limit', () => {
        expect(() => loadWith({ RATE_LIMIT_WINDOW_MS: '0' })).toThrow(
            'Invalid value for RATE_LIMIT_WINDOW_MS'
        )
    })
})

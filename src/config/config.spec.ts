import {
    ConfigError,
    loadConfig,
    loadConfigOrExit,
    readEnum,
    readInteger,
    readList,
    readTrustProxy,
    readUrl,
} from './config'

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

        it('rejects values over the maximum', () => {
            expect(() => readInteger({ N: '11' }, 'N', 7, 1, 10)).toThrow(
                'Invalid value for N: "11" (expected an integer from 1 to 10)'
            )
            expect(readInteger({ N: '10' }, 'N', 7, 1, 10)).toBe(10)
        })
    })

    describe('readEnum', () => {
        const colors = ['red', 'blue'] as const

        it('returns the default when the variable is unset or blank', () => {
            expect(readEnum({}, 'C', colors, 'red')).toBe('red')
            expect(readEnum({ C: ' ' }, 'C', colors, 'red')).toBe('red')
        })

        it('accepts the allowed values, ignoring surrounding spaces', () => {
            expect(readEnum({ C: ' blue ' }, 'C', colors, 'red')).toBe('blue')
        })

        it.each(['green', 'Blue', 'BLUE'])('rejects %p', (raw) => {
            expect(() => readEnum({ C: raw }, 'C', colors, 'red')).toThrow(
                `Invalid value for C: "${raw}" (expected one of red, blue)`
            )
        })
    })

    describe('readUrl', () => {
        it('returns the default when the variable is unset or blank', () => {
            expect(readUrl({}, 'U', 'http://d')).toBe('http://d')
            expect(readUrl({ U: ' ' }, 'U', 'http://d')).toBe('http://d')
        })

        it.each(['http://zally:8080', 'https://zally.example.com/base'])(
            'accepts %p',
            (raw) => {
                expect(readUrl({ U: raw }, 'U', 'http://d')).toBe(raw)
            }
        )

        it.each(['zally:8080', 'localhost', 'ftp://zally', 'http//zally'])(
            'rejects %p',
            (raw) => {
                expect(() => readUrl({ U: raw }, 'U', 'http://d')).toThrow(
                    `Invalid value for U: "${raw}" (expected an http or https URL)`
                )
            }
        )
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

describe('loadConfig', () => {
    it('uses secure defaults', () => {
        const config = loadConfig({})

        expect(config.allowedHosts).toEqual(['localhost', '127.0.0.1', '[::1]'])
        expect(config.rateLimit).toEqual({ windowMs: 60_000, max: 100 })
        expect(config.trustProxy).toBe(false)
        expect(config.maxRequestBodySize).toBe(4 * 1024 * 1024)
        expect(config.metrics.token).toBeUndefined()
    })

    it('caches the rule set for 5 minutes unless RULES_CACHE_TTL_MS says otherwise', () => {
        expect(
            loadConfig({ RULES_CACHE_TTL_MS: undefined }).rulesCacheTtlMs
        ).toBe(300_000)
        expect(loadConfig({ RULES_CACHE_TTL_MS: '0' }).rulesCacheTtlMs).toBe(0)
    })

    it('gives requests in flight 5 s to finish on shutdown unless SHUTDOWN_TIMEOUT_MS says otherwise', () => {
        expect(loadConfig({}).shutdownTimeoutMs).toBe(5000)
        expect(
            loadConfig({ SHUTDOWN_TIMEOUT_MS: '8000' }).shutdownTimeoutMs
        ).toBe(8000)
        expect(() => loadConfig({ SHUTDOWN_TIMEOUT_MS: '5s' })).toThrow(
            /SHUTDOWN_TIMEOUT_MS/
        )
    })

    it('bounds the health check request by 2 s unless HEALTH_CHECK_REQUEST_TIMEOUT says otherwise', () => {
        expect(
            loadConfig({ HEALTH_CHECK_REQUEST_TIMEOUT: undefined }).healthCheck
                .requestTimeoutMs
        ).toBe(2000)
        expect(
            loadConfig({ HEALTH_CHECK_REQUEST_TIMEOUT: '500' }).healthCheck
                .requestTimeoutMs
        ).toBe(500)
        expect(() => loadConfig({ HEALTH_CHECK_REQUEST_TIMEOUT: '0' })).toThrow(
            'Invalid value for HEALTH_CHECK_REQUEST_TIMEOUT'
        )
    })

    it('trims METRICS_TOKEN and treats a blank one as unset', () => {
        expect(loadConfig({ METRICS_TOKEN: ' tok ' }).metrics.token).toBe('tok')
        expect(
            loadConfig({ METRICS_TOKEN: '   ' }).metrics.token
        ).toBeUndefined()
    })

    it('fails on an invalid rate limit', () => {
        expect(() => loadConfig({ RATE_LIMIT_WINDOW_MS: '0' })).toThrow(
            'Invalid value for RATE_LIMIT_WINDOW_MS'
        )
    })

    it('defaults the server, API linter, logging and health check settings', () => {
        const config = loadConfig({})

        expect(config.environment).toBe('development')
        expect(config.port).toBe(3000)
        expect(config.url).toBe('http://localhost:8080')
        expect(config.apiLinter).toEqual({
            timeout: 10_000,
            retry: { maxRetries: 3, initialDelayMs: 500, maxDelayMs: 5000 },
            circuitBreaker: { failureThreshold: 5, resetTimeout: 30_000 },
        })
        expect(config.logging.level).toBe('info')
        expect(config.healthCheck).toEqual({
            checkIntervalMs: 60_000,
            initialCheckTimeoutMs: 5000,
            requestTimeoutMs: 2000,
        })
    })

    it('reads every setting from the environment', () => {
        const config = loadConfig({
            NODE_ENV: 'production',
            PORT: '8081',
            APILINTER_URL: 'https://zally.example.com',
            APILINTER_TIMEOUT: '2500',
            APILINTER_MAX_RETRIES: '0',
            APILINTER_INITIAL_DELAY: '0',
            APILINTER_MAX_DELAY: '100',
            APILINTER_FAILURE_THRESHOLD: '1',
            APILINTER_RESET_TIMEOUT: '1000',
            LOG_LEVEL: 'debug',
            HEALTH_CHECK_INTERVAL: '10000',
            HEALTH_CHECK_TIMEOUT: '1',
        })

        expect(config.environment).toBe('production')
        expect(config.port).toBe(8081)
        expect(config.url).toBe('https://zally.example.com')
        expect(config.apiLinter).toEqual({
            timeout: 2500,
            retry: { maxRetries: 0, initialDelayMs: 0, maxDelayMs: 100 },
            circuitBreaker: { failureThreshold: 1, resetTimeout: 1000 },
        })
        expect(config.logging.level).toBe('debug')
        expect(config.healthCheck.checkIntervalMs).toBe(10_000)
        expect(config.healthCheck.initialCheckTimeoutMs).toBe(1)
    })

    it.each([
        ['PORT', 'abc'],
        ['PORT', '0'],
        ['PORT', '65536'],
        ['APILINTER_URL', 'zally:8080'],
        ['APILINTER_TIMEOUT', 'abc'],
        ['APILINTER_TIMEOUT', '0'],
        ['APILINTER_MAX_RETRIES', 'abc'],
        ['APILINTER_MAX_RETRIES', '-1'],
        ['APILINTER_INITIAL_DELAY', 'abc'],
        ['APILINTER_MAX_DELAY', '1.5'],
        ['APILINTER_FAILURE_THRESHOLD', 'abc'],
        ['APILINTER_FAILURE_THRESHOLD', '0'],
        ['APILINTER_RESET_TIMEOUT', '0'],
        ['HEALTH_CHECK_INTERVAL', '0'],
        ['HEALTH_CHECK_TIMEOUT', 'abc'],
        ['HEALTH_CHECK_TIMEOUT', '0'],
        ['LOG_LEVEL', 'foo'],
        ['LOG_LEVEL', 'INFO'],
        ['NODE_ENV', 'prod'],
    ])('rejects %s=%p', (name, raw) => {
        expect(() => loadConfig({ [name]: raw })).toThrow(
            `Invalid value for ${name}: "${raw}"`
        )
    })

    it('reports every invalid variable at once', () => {
        let error: unknown
        try {
            loadConfig({
                PORT: 'abc',
                LOG_LEVEL: 'foo',
                APILINTER_TIMEOUT: '0',
            })
        } catch (thrown) {
            error = thrown
        }

        expect(error).toBeInstanceOf(ConfigError)
        expect((error as ConfigError).problems).toEqual([
            'Invalid value for PORT: "abc" (expected an integer from 1 to 65535)',
            'Invalid value for APILINTER_TIMEOUT: "0" (expected an integer >= 1)',
            'Invalid value for LOG_LEVEL: "foo" (expected one of error, warn, info, http, debug)',
        ])
    })
})

describe('loadConfigOrExit', () => {
    afterEach(() => jest.restoreAllMocks())

    it('returns the configuration when it is valid', () => {
        expect(loadConfigOrExit({ PORT: '8081' }).port).toBe(8081)
    })

    it('prints every problem and exits with status 1 when it is not', () => {
        const write = jest
            .spyOn(process.stderr, 'write')
            .mockImplementation(() => true)
        const exit = jest.spyOn(process, 'exit').mockImplementation(() => {
            throw new Error('exit')
        })

        expect(() =>
            loadConfigOrExit({ APILINTER_MAX_RETRIES: 'abc', NODE_ENV: 'prod' })
        ).toThrow('exit')
        expect(exit).toHaveBeenCalledWith(1)
        expect(write).toHaveBeenCalledWith(
            'Invalid configuration, not starting:\n' +
                '  Invalid value for NODE_ENV: "prod" (expected one of development, test, production)\n' +
                '  Invalid value for APILINTER_MAX_RETRIES: "abc" (expected an integer >= 0)\n'
        )
    })
})

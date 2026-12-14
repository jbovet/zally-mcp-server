import axios, { AxiosError, AxiosResponse } from 'axios'
import { SpanStatusCode } from '@opentelemetry/api'
import {
    ApiLinterHTTPClient,
    zallySyntaxErrorLocation,
} from './apiLinterHttpClient'
import {
    ApiLinterServerApiError,
    ApiLinterServerAuthError,
    ApiLinterServerNetworkError,
    InvalidSpecificationError,
    RequestCancelledError,
} from './errors'
import { AppLogger, getLogger } from './logger'
import { tracer } from './tracing'
import { Metrics } from './metrics'
import { CircuitBreakerState } from '../circuitbreaker/circuitBreaker'
import { startTestTracing, TestTracing } from '../testing/tracing'

// Mock the HTTP calls but keep the real AxiosError, which the client checks.
jest.mock('axios', () => {
    const actual = jest.requireActual('axios')
    return {
        __esModule: true,
        ...actual,
        default: { get: jest.fn(), post: jest.fn() },
    }
})
jest.mock('./logger', () => {
    const logger = {
        error: jest.fn(),
        warn: jest.fn(),
        info: jest.fn(),
        http: jest.fn(),
        debug: jest.fn(),
    }
    return { getLogger: () => logger }
})
const mockedGet = axios.get as jest.Mock
const mockedPost = axios.post as jest.Mock

const newClient = () =>
    new ApiLinterHTTPClient('http://zally.test', {
        timeout: 1000,
        retryOptions: { maxRetries: 0 },
    })

/** Zally's answer to a specification its YAML parser cannot read (captured from Zally). */
const ZALLY_YAML_ERROR = {
    title: 'Internal Server Error',
    status: 500,
    detail:
        "while parsing a flow sequence\n in 'reader', line 1, column 10:\n    openapi: [3.0.0\n             ^\n" +
        "expected ',' or ']', but got :\n in 'reader', line 2, column 3:\n      : broken: {\n      ^\n",
}

const httpError = (status: number, data?: unknown) =>
    new AxiosError(
        `Request failed with status code ${status}`,
        'ERR_BAD_RESPONSE',
        undefined,
        undefined,
        { status, data } as AxiosResponse
    )

describe('ApiLinterHTTPClient.listRules', () => {
    const client = newClient()

    beforeEach(() => mockedGet.mockReset())

    it('maps the rules returned by Zally /supported-rules', async () => {
        mockedGet.mockResolvedValue({
            data: {
                rules: [
                    {
                        title: 'Provide API Specification using OpenAPI',
                        type: 'MUST',
                        url: 'https://guidelines/#101',
                        code: '101',
                        is_active: true,
                    },
                ],
            },
        })

        const rules = await client.listRules(true)

        expect(mockedGet).toHaveBeenCalledWith(
            'http://zally.test/supported-rules?is_active=true',
            expect.any(Object)
        )
        expect(rules).toEqual([
            expect.objectContaining({
                title: 'Provide API Specification using OpenAPI',
                type: 'MUST',
                url: 'https://guidelines/#101',
                code: '101',
                isActive: true,
            }),
        ])
    })

    it('asks Zally for the inactive rules with is_active=false', async () => {
        mockedGet.mockResolvedValue({ data: { rules: [] } })

        await client.listRules(false)

        expect(mockedGet).toHaveBeenCalledWith(
            'http://zally.test/supported-rules?is_active=false',
            expect.any(Object)
        )
    })

    it('asks Zally for every rule when isActive is not given', async () => {
        mockedGet.mockResolvedValue({ data: { rules: [] } })

        await client.listRules()

        // `is_active=undefined` would get a 400 from Zally
        expect(mockedGet).toHaveBeenCalledWith(
            'http://zally.test/supported-rules',
            expect.any(Object)
        )
    })
})

describe('ApiLinterHTTPClient.validateSpec', () => {
    const client = newClient()

    beforeEach(() => {
        mockedPost.mockReset()
        mockedPost.mockResolvedValue({ data: { violations: [] } })
    })

    it('sends only the specification when no rules are ignored', async () => {
        await client.validateSpec('openapi: 3.0.0')
        await client.validateSpec('openapi: 3.0.0', [])

        for (const call of mockedPost.mock.calls) {
            expect(call[0]).toBe('http://zally.test/api-violations')
            expect(call[1]).toEqual({ api_definition_string: 'openapi: 3.0.0' })
        }
    })

    it('sends ignored rule IDs as ignore_rules', async () => {
        await client.validateSpec('openapi: 3.0.0', ['215', '101'])

        expect(mockedPost).toHaveBeenCalledWith(
            'http://zally.test/api-violations',
            {
                api_definition_string: 'openapi: 3.0.0',
                ignore_rules: ['215', '101'],
            },
            expect.any(Object)
        )
    })
})

describe('ApiLinterHTTPClient errors', () => {
    beforeEach(() => mockedPost.mockReset())

    it.each([
        [400, ApiLinterServerApiError],
        [401, ApiLinterServerAuthError],
        [422, ApiLinterServerApiError],
        [503, ApiLinterServerApiError],
    ])('keeps the upstream status %p', async (status, errorClass) => {
        mockedPost.mockRejectedValue(httpError(status))

        const error = await newClient()
            .validateSpec('{}')
            .catch((e: unknown) => e)

        expect(error).toBeInstanceOf(errorClass)
        expect(error).toMatchObject({ statusCode: status })
    })

    it('reports a failure without a response as a network error', async () => {
        mockedPost.mockRejectedValue(
            new Error('connect ECONNREFUSED 10.0.0.5:8080')
        )

        await expect(newClient().validateSpec('{}')).rejects.toBeInstanceOf(
            ApiLinterServerNetworkError
        )
    })
})

describe('zallySyntaxErrorLocation', () => {
    it('finds where the YAML parser failed (the last mark)', () => {
        expect(zallySyntaxErrorLocation(500, ZALLY_YAML_ERROR)).toEqual({
            line: 2,
            column: 3,
        })
    })

    it.each([
        ['another status', 502, ZALLY_YAML_ERROR],
        ['a 500 without parser marks', 500, { detail: 'NullPointerException' }],
        ['a 500 without detail', 500, 'Internal Server Error'],
        ['no body', 500, undefined],
    ])('ignores %s', (_case, status, body) => {
        expect(zallySyntaxErrorLocation(status, body)).toBeUndefined()
    })
})

describe('ApiLinterHTTPClient failures and rejected requests', () => {
    const client = (failureThreshold = 2) =>
        new ApiLinterHTTPClient('http://zally.test', {
            retryOptions: { maxRetries: 3, initialDelayMs: 1, jitter: false },
            circuitBreakerOptions: { failureThreshold },
        })

    beforeEach(() => mockedPost.mockReset())

    it('reports a specification Zally cannot parse as invalid, without retrying', async () => {
        mockedPost.mockRejectedValue(httpError(500, ZALLY_YAML_ERROR))

        const error = await client()
            .validateSpec('openapi: [3.0.0')
            .catch((e: unknown) => e)

        expect(error).toBeInstanceOf(InvalidSpecificationError)
        expect(error).toMatchObject({ line: 2, column: 3 })
        expect(mockedPost).toHaveBeenCalledTimes(1)
    })

    it('does not open the circuit for invalid specifications or 4xx', async () => {
        const zally = client(2)
        mockedPost.mockRejectedValueOnce(httpError(500, ZALLY_YAML_ERROR))
        mockedPost.mockRejectedValueOnce(httpError(500, ZALLY_YAML_ERROR))
        mockedPost.mockRejectedValueOnce(httpError(400))
        mockedPost.mockRejectedValueOnce(httpError(422))
        for (let i = 0; i < 4; i++) {
            await zally.validateSpec('x').catch(() => undefined)
        }
        mockedPost.mockResolvedValue({ data: { violations: [] } })

        await expect(zally.validateSpec('{}')).resolves.toMatchObject({
            violations: [],
        })
        expect(mockedPost).toHaveBeenCalledTimes(5)
    })

    it('retries other 5xx and counts them towards opening the circuit', async () => {
        const zally = client(1)
        mockedPost.mockRejectedValue(httpError(503))

        await expect(zally.validateSpec('{}')).rejects.toMatchObject({
            statusCode: 503,
        })
        expect(mockedPost).toHaveBeenCalledTimes(4)
        await expect(zally.validateSpec('{}')).rejects.toThrow(
            /Service unavailable .* is open/
        )
        expect(mockedPost).toHaveBeenCalledTimes(4)
    })

    it('reports a request that got no response as a network error', async () => {
        // What axios really throws when Zally is down: no response.
        mockedPost.mockRejectedValue(
            new AxiosError(
                'connect ECONNREFUSED 127.0.0.1:8000',
                'ECONNREFUSED'
            )
        )

        const error = await client()
            .validateSpec('{}')
            .catch((e: unknown) => e as Error)

        expect(error).toBeInstanceOf(ApiLinterServerNetworkError)
        expect(error.message).toBe(
            'Network error when validating specification: ECONNREFUSED'
        )
        expect(mockedPost).toHaveBeenCalledTimes(4)
    })
})

describe('ApiLinterHTTPClient metrics', () => {
    let recordCall: jest.SpyInstance
    let recordState: jest.SpyInstance

    // The spies go in before the client is built: it hands the circuit
    // breaker a reference to recordCircuitBreakerState
    beforeEach(() => {
        mockedPost.mockReset()
        recordCall = jest.spyOn(Metrics, 'recordApiLinterCall')
        recordState = jest.spyOn(Metrics, 'recordCircuitBreakerState')
    })
    afterEach(() => jest.restoreAllMocks())

    const client = (failureThreshold = 5) =>
        new ApiLinterHTTPClient('http://zally.test', {
            retryOptions: { maxRetries: 3, initialDelayMs: 1, jitter: false },
            circuitBreakerOptions: { failureThreshold },
        })

    it('reports the circuit as closed when the client is built', () => {
        client()

        expect(recordState).toHaveBeenCalledWith(CircuitBreakerState.CLOSED)
    })

    it('records a successful call with its operation', async () => {
        mockedPost.mockResolvedValue({ data: { violations: [] } })
        mockedGet.mockResolvedValue({ data: { rules: [] } })
        const zally = client()

        await zally.validateSpec('{}')
        await zally.listRules(true)

        expect(recordCall).toHaveBeenNthCalledWith(
            1,
            'validateSpec',
            'success',
            expect.any(Number),
            1,
            undefined
        )
        expect(recordCall).toHaveBeenNthCalledWith(
            2,
            'listRules',
            'success',
            expect.any(Number),
            1,
            undefined
        )
    })

    it('records an invalid specification as rejected, not as a failure', async () => {
        mockedPost.mockRejectedValue(httpError(500, ZALLY_YAML_ERROR))

        await client()
            .validateSpec('a: b: c')
            .catch(() => undefined)

        expect(recordCall).toHaveBeenCalledWith(
            'validateSpec',
            'rejected',
            expect.any(Number),
            1,
            'InvalidSpecificationError'
        )
    })

    it('records failures with their attempts, and the circuit opening', async () => {
        mockedPost.mockRejectedValue(httpError(503))
        const zally = client(1)

        await zally.validateSpec('{}').catch(() => undefined)
        await zally.validateSpec('{}').catch(() => undefined)

        expect(recordCall).toHaveBeenNthCalledWith(
            1,
            'validateSpec',
            'failure',
            expect.any(Number),
            4,
            'ApiLinterServerApiError'
        )
        expect(recordState).toHaveBeenLastCalledWith(CircuitBreakerState.OPEN)
        // Failed fast by the open circuit: no attempt at all
        expect(recordCall).toHaveBeenNthCalledWith(
            2,
            'validateSpec',
            'failure',
            expect.any(Number),
            0,
            'ApiLinterServerNetworkError'
        )
    })
})

describe('ApiLinterHTTPClient tracing', () => {
    let tracing: TestTracing

    beforeAll(() => {
        tracing = startTestTracing()
    })
    afterAll(() => tracing.stop())
    beforeEach(() => {
        tracing.exporter.reset()
        mockedGet.mockReset()
    })

    /** Runs `fn` inside a parent span, as an MCP request does. */
    const traced = <T>(fn: () => Promise<T>) =>
        tracer.startActiveSpan('tools/call', async (parent) => {
            try {
                return await fn()
            } finally {
                parent.end()
            }
        })
    const clientSpan = () =>
        tracing.exporter
            .getFinishedSpans()
            .find((span) => span.name.startsWith('apilinter.'))

    it('groups the attempts of one request in an apilinter span', async () => {
        const client = new ApiLinterHTTPClient('http://zally.test', {
            retryOptions: { maxRetries: 2, initialDelayMs: 1, jitter: false },
        })
        mockedGet
            .mockRejectedValueOnce(new Error('socket hang up'))
            .mockResolvedValueOnce({ data: { rules: [] } })

        await traced(() => client.listRules(true))

        expect(clientSpan()).toMatchObject({
            name: 'apilinter.listRules',
            attributes: {
                'apilinter.operation': 'listRules',
                'apilinter.circuit_breaker.state': 'CLOSED',
                'apilinter.attempts': 2,
            },
            status: { code: SpanStatusCode.UNSET },
        })
    })

    it('records the mapped error, and no attempt while the circuit is open', async () => {
        const client = new ApiLinterHTTPClient('http://zally.test', {
            retryOptions: { maxRetries: 0 },
            circuitBreakerOptions: { failureThreshold: 1 },
        })
        mockedGet.mockRejectedValue(new Error('ECONNREFUSED'))
        await client.listRules(true).catch(() => undefined) // opens the circuit

        await expect(traced(() => client.listRules(true))).rejects.toThrow(
            ApiLinterServerNetworkError
        )

        expect(clientSpan()).toMatchObject({
            attributes: {
                'apilinter.circuit_breaker.state': 'OPEN',
                'apilinter.attempts': 0,
                'error.type': 'ApiLinterServerNetworkError',
            },
            status: { code: SpanStatusCode.ERROR },
        })
    })

    it('records an invalid specification as one rejected attempt', async () => {
        mockedPost.mockReset()
        mockedPost.mockRejectedValue(httpError(500, ZALLY_YAML_ERROR))

        await traced(() => newClient().validateSpec('x')).catch(() => undefined)

        expect(clientSpan()).toMatchObject({
            name: 'apilinter.validateSpec',
            attributes: {
                'apilinter.attempts': 1,
                'error.type': 'InvalidSpecificationError',
            },
        })
    })

    it('does not trace requests made outside a trace', async () => {
        mockedGet.mockResolvedValue({ data: { rules: [] } })

        await newClient().listRules(true)

        expect(tracing.exporter.getFinishedSpans()).toEqual([])
    })
})

describe('ApiLinterHTTPClient.checkAvailability', () => {
    const networkError = () =>
        new AxiosError('connect ECONNREFUSED 127.0.0.1:8000', 'ECONNREFUSED')

    // Retries and a circuit that opens on the first failure, so the test
    // shows the health check uses neither
    const client = () =>
        new ApiLinterHTTPClient('http://zally.test', {
            timeout: 10_000,
            retryOptions: { maxRetries: 3, initialDelayMs: 1, jitter: false },
            circuitBreakerOptions: { failureThreshold: 1 },
        })

    beforeEach(() => {
        mockedGet.mockReset()
        mockedPost.mockReset()
    })
    afterEach(() => jest.restoreAllMocks())

    it('sends one request to /supported-rules with its own timeout', async () => {
        mockedGet.mockResolvedValue({ data: { rules: [] } })

        await expect(client().checkAvailability(2000)).resolves.toBeUndefined()

        expect(mockedGet).toHaveBeenCalledTimes(1)
        expect(mockedGet).toHaveBeenCalledWith(
            'http://zally.test/supported-rules?is_active=true',
            expect.objectContaining({ timeout: 2000 })
        )
    })

    it('fails at once, without retrying', async () => {
        mockedGet.mockRejectedValue(networkError())

        await expect(client().checkAvailability(2000)).rejects.toThrow(
            new ApiLinterServerNetworkError(
                'Network error when checking availability: ECONNREFUSED'
            )
        )
        expect(mockedGet).toHaveBeenCalledTimes(1)
    })

    it('neither opens the circuit nor is stopped by an open one', async () => {
        const zally = client()

        // A failed check does not open the circuit for the tools
        mockedGet.mockRejectedValueOnce(networkError())
        await zally.checkAvailability(2000).catch(() => undefined)
        mockedPost.mockResolvedValue({ data: { violations: [] } })
        await expect(zally.validateSpec('{}')).resolves.toMatchObject({
            violations: [],
        })

        // Once the tools open it, checks still reach Zally
        mockedPost.mockRejectedValue(networkError())
        await zally.validateSpec('{}').catch(() => undefined)
        await expect(zally.validateSpec('{}')).rejects.toThrow(/is open/)
        mockedGet.mockResolvedValue({ data: { rules: [] } })
        await expect(zally.checkAvailability(2000)).resolves.toBeUndefined()
    })

    it('records the check as the healthCheck operation', async () => {
        const recordCall = jest.spyOn(Metrics, 'recordApiLinterCall')
        mockedGet.mockRejectedValue(networkError())

        await client()
            .checkAvailability(2000)
            .catch(() => undefined)

        expect(recordCall).toHaveBeenCalledWith(
            'healthCheck',
            'failure',
            expect.any(Number),
            1,
            'ApiLinterServerNetworkError'
        )
    })
})

describe('ApiLinterHTTPClient cancellation', () => {
    let recordCall: jest.SpyInstance

    beforeEach(() => {
        mockedGet.mockReset()
        mockedPost.mockReset()
        recordCall = jest.spyOn(Metrics, 'recordApiLinterCall')
    })
    afterEach(() => jest.restoreAllMocks())

    // Retries with a long backoff, and a circuit that opens on one failure
    const client = (initialDelayMs = 1) =>
        new ApiLinterHTTPClient('http://zally.test', {
            retryOptions: {
                maxRetries: 3,
                initialDelayMs,
                maxDelayMs: initialDelayMs,
                jitter: false,
            },
            circuitBreakerOptions: { failureThreshold: 1 },
        })

    /** What axios does once the request's signal aborts. */
    const canceled = () => new axios.CanceledError('canceled')

    it('gives the caller signal to axios', async () => {
        mockedPost.mockResolvedValue({ data: { violations: [] } })
        mockedGet.mockResolvedValue({ data: { rules: [] } })
        const { signal } = new AbortController()
        const zally = client()

        await zally.validateSpec('{}', undefined, signal)
        await zally.listRules(true, signal)

        expect(mockedPost.mock.calls[0][2]).toMatchObject({ signal })
        expect(mockedGet.mock.calls[0][1]).toMatchObject({ signal })
    })

    it('stops at once when the caller gives up during a request', async () => {
        const caller = new AbortController()
        mockedPost.mockImplementation(async () => {
            caller.abort()
            throw canceled()
        })
        const zally = client()

        await expect(
            zally.validateSpec('{}', undefined, caller.signal)
        ).rejects.toThrow(RequestCancelledError)

        expect(mockedPost).toHaveBeenCalledTimes(1)
        expect(recordCall).toHaveBeenCalledWith(
            'validateSpec',
            'cancelled',
            expect.any(Number),
            1,
            'RequestCancelledError'
        )
    })

    it('makes no more attempts when the caller gives up during the backoff', async () => {
        const caller = new AbortController()
        mockedPost.mockRejectedValue(httpError(503))
        const started = performance.now()

        const call = client(60_000).validateSpec('{}', undefined, caller.signal)
        await new Promise((resolve) => setTimeout(resolve, 20))
        caller.abort()

        await expect(call).rejects.toThrow(RequestCancelledError)
        expect(performance.now() - started).toBeLessThan(5000)
        expect(mockedPost).toHaveBeenCalledTimes(1)
        expect(recordCall).toHaveBeenCalledWith(
            'validateSpec',
            'cancelled',
            expect.any(Number),
            1,
            'RequestCancelledError'
        )
    })

    it('does not open the circuit for cancelled calls', async () => {
        const zally = client()
        for (let i = 0; i < 3; i++) {
            const caller = new AbortController()
            mockedPost.mockImplementationOnce(async () => {
                caller.abort()
                throw canceled()
            })
            await zally
                .validateSpec('{}', undefined, caller.signal)
                .catch(() => undefined)
        }

        mockedPost.mockResolvedValue({ data: { violations: [] } })
        await expect(zally.validateSpec('{}')).resolves.toMatchObject({
            violations: [],
        })
    })

    it('makes no request for a caller that already gave up', async () => {
        await expect(
            client().listRules(true, AbortSignal.abort())
        ).rejects.toThrow(RequestCancelledError)
        expect(mockedGet).not.toHaveBeenCalled()
    })
})

describe('ApiLinterHTTPClient logging', () => {
    beforeEach(() => {
        mockedPost.mockReset()
        jest.clearAllMocks()
    })

    it('logs a failed call, retries included, at debug level only', async () => {
        mockedPost.mockRejectedValue(httpError(503))
        const logger = {
            error: jest.fn(),
            warn: jest.fn(),
            info: jest.fn(),
            debug: jest.fn(),
        }
        const zally = new ApiLinterHTTPClient('http://zally.test', {
            retryOptions: { maxRetries: 3, initialDelayMs: 1, jitter: false },
            circuitBreakerOptions: { failureThreshold: 1 },
            logger: logger as unknown as AppLogger,
        })

        await expect(zally.validateSpec('{}')).rejects.toThrow(
            ApiLinterServerApiError
        )

        expect(mockedPost).toHaveBeenCalledTimes(4)
        // The client's own logger, and the one the retries and the
        // circuit breaker use: the MCP layer logs the failure once
        for (const log of [logger, getLogger()]) {
            expect(log.error).not.toHaveBeenCalled()
            expect(log.warn).not.toHaveBeenCalled()
        }
    })
})

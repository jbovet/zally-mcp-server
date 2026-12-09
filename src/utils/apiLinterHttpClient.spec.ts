import axios, { AxiosError, AxiosResponse } from 'axios'
import { ApiLinterHTTPClient } from './apiLinterHttpClient'
import {
    ApiLinterServerApiError,
    ApiLinterServerAuthError,
    ApiLinterServerNetworkError,
} from './errors'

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
            'http://zally.test/supported-rules?isActive=true',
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
    const httpError = (status: number) =>
        new AxiosError(
            `Request failed with status code ${status}`,
            'ERR_BAD_RESPONSE',
            undefined,
            undefined,
            { status } as AxiosResponse
        )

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

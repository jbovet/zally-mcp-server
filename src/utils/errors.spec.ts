import {
    ApLinterServerError,
    ApiLinterServerAuthError,
    ApiLinterServerApiError,
    ApiLinterServerNetworkError,
    InvalidSpecificationError,
    isUpstreamFailure,
    toPublicErrorMessage,
} from './errors'

describe('ApiLinterServer Error Classes', () => {
    describe('ApLinterServerError', () => {
        it('should initialize with the provided message', () => {
            const errorMessage = 'Test error message'

            const error = new ApLinterServerError(errorMessage)

            expect(error.message).toBe(errorMessage)
            expect(error.name).toBe('ApLinterServerError')
        })

        it('should store statusCode when provided', () => {
            const errorMessage = 'Test error message'
            const statusCode = 500

            const error = new ApLinterServerError(errorMessage, statusCode)

            expect(error.statusCode).toBe(statusCode)
        })

        it('should store response data when provided', () => {
            const errorMessage = 'Test error message'
            const statusCode = 500
            const responseData = { errors: ['Something went wrong'] }

            const error = new ApLinterServerError(
                errorMessage,
                statusCode,
                responseData
            )

            expect(error.response).toBe(responseData)
        })

        it('should have undefined statusCode and response when not provided', () => {
            const errorMessage = 'Test error message'

            const error = new ApLinterServerError(errorMessage)

            expect(error.statusCode).toBeUndefined()
            expect(error.response).toBeUndefined()
        })

        it('should be instance of Error', () => {
            const error = new ApLinterServerError('Test error message')

            expect(error).toBeInstanceOf(Error)
        })
    })

    describe('ApiLinterServerAuthError', () => {
        it('should initialize with the provided message', () => {
            const errorMessage = 'Authentication test error'

            const error = new ApiLinterServerAuthError(errorMessage)

            expect(error.message).toBe(errorMessage)
            expect(error.name).toBe('ApiLinterServerAuthError')
        })

        it('should store statusCode when provided', () => {
            const errorMessage = 'Authentication test error'
            const statusCode = 401

            const error = new ApiLinterServerAuthError(errorMessage, statusCode)

            expect(error.statusCode).toBe(statusCode)
        })

        it('should store response data when provided', () => {
            const errorMessage = 'Authentication test error'
            const statusCode = 403
            const responseData = { errors: ['Forbidden'] }

            const error = new ApiLinterServerAuthError(
                errorMessage,
                statusCode,
                responseData
            )

            expect(error.response).toBe(responseData)
        })

        it('should be instance of ApLinterServerError', () => {
            const error = new ApiLinterServerAuthError(
                'Authentication test error'
            )

            expect(error).toBeInstanceOf(ApLinterServerError)
        })

        it('should be instance of Error', () => {
            const error = new ApiLinterServerAuthError(
                'Authentication test error'
            )

            expect(error).toBeInstanceOf(Error)
        })
    })

    describe('ApiLinterServerApiError', () => {
        it('should initialize with the provided message', () => {
            const errorMessage = 'API test error'

            const error = new ApiLinterServerApiError(errorMessage)

            expect(error.message).toBe(errorMessage)
            expect(error.name).toBe('ApiLinterServerApiError')
        })

        it('should store statusCode when provided', () => {
            const errorMessage = 'API test error'
            const statusCode = 400

            const error = new ApiLinterServerApiError(errorMessage, statusCode)

            expect(error.statusCode).toBe(statusCode)
        })

        it('should store response data when provided', () => {
            const errorMessage = 'API test error'
            const statusCode = 422
            const responseData = { errors: ['Validation failed'] }

            const error = new ApiLinterServerApiError(
                errorMessage,
                statusCode,
                responseData
            )

            expect(error.response).toBe(responseData)
        })

        it('should be instance of ApLinterServerError', () => {
            const error = new ApiLinterServerApiError('API test error')

            expect(error).toBeInstanceOf(ApLinterServerError)
        })

        it('should be instance of Error', () => {
            const error = new ApiLinterServerApiError('API test error')

            expect(error).toBeInstanceOf(Error)
        })
    })

    describe('ApiLinterServerNetworkError', () => {
        it('should initialize with the provided message', () => {
            const errorMessage = 'Network test error'

            const error = new ApiLinterServerNetworkError(errorMessage)

            expect(error.message).toBe(errorMessage)
            expect(error.name).toBe('ApiLinterServerNetworkError')
        })

        it('should have undefined statusCode and response', () => {
            const errorMessage = 'Network test error'

            const error = new ApiLinterServerNetworkError(errorMessage)

            expect(error.statusCode).toBeUndefined()
            expect(error.response).toBeUndefined()
        })

        it('should be instance of ApLinterServerError', () => {
            const error = new ApiLinterServerNetworkError('Network test error')

            expect(error).toBeInstanceOf(ApLinterServerError)
        })

        it('should be instance of Error', () => {
            const error = new ApiLinterServerNetworkError('Network test error')

            expect(error).toBeInstanceOf(Error)
        })

        it('should not allow setting statusCode or response', () => {
            const errorMessage = 'Network test error'
            const statusCode = 0
            const responseData = { detail: 'should not be stored' }

            const error = new ApiLinterServerNetworkError(errorMessage)

            expect(error.statusCode).toBeUndefined()
            expect(error.response).toBeUndefined()
        })
    })

    describe('Error inheritance', () => {
        it('should maintain proper prototype chain', () => {
            const baseError = new ApLinterServerError('Base error')
            const authError = new ApiLinterServerAuthError('Auth error')
            const apiError = new ApiLinterServerApiError('API error')
            const networkError = new ApiLinterServerNetworkError(
                'Network error'
            )

            expect(Object.getPrototypeOf(baseError)).toBe(
                ApLinterServerError.prototype
            )
            expect(Object.getPrototypeOf(authError)).toBe(
                ApiLinterServerAuthError.prototype
            )
            expect(Object.getPrototypeOf(apiError)).toBe(
                ApiLinterServerApiError.prototype
            )
            expect(Object.getPrototypeOf(networkError)).toBe(
                ApiLinterServerNetworkError.prototype
            )

            expect(
                Object.getPrototypeOf(ApiLinterServerAuthError.prototype)
            ).toBe(ApLinterServerError.prototype)
            expect(
                Object.getPrototypeOf(ApiLinterServerApiError.prototype)
            ).toBe(ApLinterServerError.prototype)
            expect(
                Object.getPrototypeOf(ApiLinterServerNetworkError.prototype)
            ).toBe(ApLinterServerError.prototype)
            expect(Object.getPrototypeOf(ApLinterServerError.prototype)).toBe(
                Error.prototype
            )
        })

        it('should properly identify error types using instanceof', () => {
            const baseError = new ApLinterServerError('Base error')
            const authError = new ApiLinterServerAuthError('Auth error')
            const apiError = new ApiLinterServerApiError('API error')
            const networkError = new ApiLinterServerNetworkError(
                'Network error'
            )

            expect(authError instanceof ApiLinterServerAuthError).toBe(true)
            expect(authError instanceof ApLinterServerError).toBe(true)
            expect(authError instanceof Error).toBe(true)

            expect(apiError instanceof ApiLinterServerApiError).toBe(true)
            expect(apiError instanceof ApLinterServerError).toBe(true)
            expect(apiError instanceof Error).toBe(true)

            expect(networkError instanceof ApiLinterServerNetworkError).toBe(
                true
            )
            expect(networkError instanceof ApLinterServerError).toBe(true)
            expect(networkError instanceof Error).toBe(true)

            expect(baseError instanceof ApiLinterServerAuthError).toBe(false)
            expect(baseError instanceof ApiLinterServerApiError).toBe(false)
            expect(baseError instanceof ApiLinterServerNetworkError).toBe(false)

            expect(authError instanceof ApiLinterServerApiError).toBe(false)
            expect(authError instanceof ApiLinterServerNetworkError).toBe(false)

            expect(apiError instanceof ApiLinterServerAuthError).toBe(false)
            expect(apiError instanceof ApiLinterServerNetworkError).toBe(false)

            expect(networkError instanceof ApiLinterServerAuthError).toBe(false)
            expect(networkError instanceof ApiLinterServerApiError).toBe(false)
        })
    })
})

describe('toPublicErrorMessage', () => {
    const REJECTED =
        'The API linter rejected the request; check that the specification is valid OpenAPI or Swagger in JSON or YAML'
    const UNAVAILABLE = 'The API linter service is unavailable; try again later'

    it.each([400, 422])(
        'reports an upstream %p as a rejected request',
        (status) => {
            expect(
                toPublicErrorMessage(
                    new ApiLinterServerApiError('Invalid format: x', status)
                )
            ).toBe(REJECTED)
        }
    )

    it.each([
        ['an upstream 5xx', new ApiLinterServerApiError('boom', 503)],
        ['an API error without status', new ApiLinterServerApiError('boom')],
        ['an auth error', new ApiLinterServerAuthError('denied', 401)],
        [
            'a network error',
            new ApiLinterServerNetworkError(
                'Network error: connect ECONNREFUSED 10.0.0.5:8080'
            ),
        ],
    ])('reports %s as unavailable', (_case, error) => {
        expect(toPublicErrorMessage(error)).toBe(UNAVAILABLE)
    })

    it('points to the syntax error of an invalid specification', () => {
        expect(
            toPublicErrorMessage(
                new InvalidSpecificationError('Invalid syntax', 500, 2, 3)
            )
        ).toBe(
            'The specification is not valid YAML or JSON (syntax error at line 2, column 3); fix it and try again'
        )
        expect(
            toPublicErrorMessage(
                new InvalidSpecificationError('Invalid syntax')
            )
        ).toBe(
            'The specification is not valid YAML or JSON; fix it and try again'
        )
    })

    it('hides unexpected errors behind a generic message', () => {
        expect(toPublicErrorMessage(new Error('secret detail'))).toBe(
            'Internal server error'
        )
        expect(toPublicErrorMessage('a string')).toBe('Internal server error')
    })
})

describe('isUpstreamFailure', () => {
    it.each([
        ['a network error', new ApiLinterServerNetworkError('ECONNREFUSED')],
        ['a 500', new ApiLinterServerApiError('boom', 500)],
        ['a 503', new ApiLinterServerApiError('boom', 503)],
        ['a 429', new ApiLinterServerApiError('slow down', 429)],
        ['a 408', new ApiLinterServerApiError('timeout', 408)],
        ['an API error without status', new ApiLinterServerApiError('boom')],
        ['an unexpected error', new Error('bug')],
    ])('counts %s as a failure of the API linter', (_case, error) => {
        expect(isUpstreamFailure(error)).toBe(true)
    })

    it.each([
        [
            'an invalid specification (even as a 500)',
            new InvalidSpecificationError('syntax', 500, 1, 1),
        ],
        ['a 400', new ApiLinterServerApiError('Invalid format', 400)],
        ['a 422', new ApiLinterServerApiError('unprocessable', 422)],
        ['a 401', new ApiLinterServerAuthError('denied', 401)],
    ])('does not count %s, a rejected request', (_case, error) => {
        expect(isUpstreamFailure(error)).toBe(false)
    })
})

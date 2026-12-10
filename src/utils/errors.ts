/**
 * Base class for all ApiLinterServer-related errors.
 * Provides common properties for HTTP status code and response data.
 */
export class ApiLinterServerError extends Error {
    statusCode?: number
    response?: unknown

    /**
     * Creates a new ApiLinterServer error.
     * @param message - The error message
     * @param statusCode - The HTTP status code, if applicable
     * @param response - The raw response data, if available
     */
    constructor(message: string, statusCode?: number, response?: unknown) {
        super(message)
        this.name = 'ApiLinterServerError'
        this.statusCode = statusCode
        this.response = response
    }
}

/**
 * Error thrown when authentication fails with the ApiLinterServer API.
 * This typically indicates incorrect credentials or insufficient permissions.
 */
export class ApiLinterServerAuthError extends ApiLinterServerError {
    /**
     * Creates a new ApiLinterServer authentication error.
     * @param message - The error message
     * @param statusCode - The HTTP status code (typically 401 or 403)
     * @param response - The raw response data, if available
     */
    constructor(message: string, statusCode?: number, response?: unknown) {
        super(message, statusCode, response)
        this.name = 'ApiLinterServerAuthError'
    }
}

/**
 * Error thrown when the ApiLinterServer API returns an error response.
 * This typically indicates invalid parameters or a server-side issue.
 */
export class ApiLinterServerApiError extends ApiLinterServerError {
    /**
     * Creates a new ApiLinterServer API error.
     * @param message - The error message
     * @param statusCode - The HTTP status code
     * @param response - The raw response data, if available
     */
    constructor(message: string, statusCode?: number, response?: unknown) {
        super(message, statusCode, response)
        this.name = 'ApiLinterServerApiError'
    }
}

/**
 * Error thrown when network communication with ApiLinterServer fails.
 * This typically indicates connectivity issues or timeouts.
 */
export class ApiLinterServerNetworkError extends ApiLinterServerError {
    /**
     * Creates a new ApiLinterServer network error.
     * @param message - The error message
     */
    constructor(message: string) {
        super(message)
        this.name = 'ApiLinterServerNetworkError'
    }
}

/**
 * The caller gave up on a request to the API linter (the MCP client
 * disconnected or cancelled it, or the server is shutting down) before it
 * ended. It says nothing about the API linter, so it is neither retried
 * nor counted as a failure.
 */
export class RequestCancelledError extends ApiLinterServerError {
    /**
     * Creates a new cancellation error.
     * @param message - The error message
     */
    constructor(message: string) {
        super(message)
        this.name = 'RequestCancelledError'
    }
}

/**
 * The API linter could not parse the specification: a YAML or JSON syntax
 * error in the client's input. Zally reports these as a 500, but they are
 * the client's to fix, so they are neither retried nor counted as a failure
 * of the API linter.
 */
export class InvalidSpecificationError extends ApiLinterServerApiError {
    /**
     * @param line - 1-based line of the syntax error, when known
     * @param column - 1-based column of the syntax error, when known
     */
    constructor(
        message: string,
        statusCode?: number,
        readonly line?: number,
        readonly column?: number
    ) {
        super(message, statusCode)
        this.name = 'InvalidSpecificationError'
    }
}

/**
 * Whether an error means the API linter itself failed (unreachable, 5xx,
 * overloaded) rather than rejecting the request (4xx, invalid
 * specification) or the caller giving up on it. Only these are worth
 * retrying and count towards opening the circuit breaker; errors that are
 * not API linter errors count too.
 */
export function isUpstreamFailure(error: unknown): boolean {
    if (
        error instanceof InvalidSpecificationError ||
        error instanceof RequestCancelledError
    ) {
        return false
    }
    if (error instanceof ApiLinterServerError) {
        const status = error.statusCode
        return (
            status === undefined ||
            status >= 500 ||
            status === 408 ||
            status === 429
        )
    }
    return true
}

const REJECTED_REQUEST_STATUSES: ReadonlySet<number> = new Set([400, 422])

/**
 * Message that is safe to return to MCP clients for an error.
 *
 * Upstream error messages can carry internal details (addresses, URLs,
 * stack traces), so clients only get a category; the full error belongs in
 * the server logs.
 */
export function toPublicErrorMessage(error: unknown): string {
    if (error instanceof RequestCancelledError) {
        return 'The request was cancelled'
    }
    if (error instanceof InvalidSpecificationError) {
        const where =
            error.line !== undefined
                ? ` (syntax error at line ${error.line}, column ${error.column})`
                : ''
        return `The specification is not valid YAML or JSON${where}; fix it and try again`
    }
    if (
        error instanceof ApiLinterServerApiError &&
        error.statusCode !== undefined &&
        REJECTED_REQUEST_STATUSES.has(error.statusCode)
    ) {
        return 'The API linter rejected the request; check that the specification is valid OpenAPI or Swagger in JSON or YAML'
    }
    if (error instanceof ApiLinterServerError) {
        return 'The API linter service is unavailable; try again later'
    }
    return 'Internal server error'
}

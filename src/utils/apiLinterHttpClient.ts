import {
    CircuitBreaker,
    CircuitBreakerOptions,
    CircuitOpenError,
} from '../circuitbreaker/circuitBreaker'
import { RetryOptions, RetryManager } from '../circuitbreaker/retry'
import { Rule, LinterResult, Violation } from '../models/apiLinter'
import {
    ApiLinterServerApiError,
    ApiLinterServerAuthError,
    ApiLinterServerNetworkError,
    ApiLinterServerError,
    InvalidSpecificationError,
    isUpstreamFailure,
    RequestCancelledError,
} from './errors'
import axios, { AxiosError, AxiosRequestConfig } from 'axios'
import { AppLogger } from './logger'
import { withSpan } from './tracing'
import { Metrics, Outcome } from './metrics'

/**
 * Configuration options for the ApiLinterHTTPClient
 */
export interface ApiLinterClientOptions {
    baseUrl: string
    timeout?: number
    retryOptions?: Partial<RetryOptions>
    circuitBreakerOptions?: Partial<CircuitBreakerOptions>
    logger?: AppLogger
}

/** A rule as Zally's `/supported-rules` returns it. */
interface ZallyRule extends Omit<Rule, 'isActive'> {
    is_active: boolean
}

/** A violation as Zally's `/api-violations` returns it; any field may be missing. */
interface ZallyViolation {
    title?: string
    description?: string
    violation_type?: string
    rule_link?: string
    paths?: string[]
    start_line?: number
    end_line?: number
}

/** Body of Zally's `/api-violations` response. */
interface ZallyViolationsResponse {
    external_id?: string
    message?: string
    violations?: ZallyViolation[]
}

/**
 * Client for making HTTP requests to the ApiLinterServer API.
 * Handles authentication, error handling, and response parsing.
 * Includes retry and circuit breaker patterns for resilience.
 */
export class ApiLinterHTTPClient {
    private apiLinterUrl: string
    private retryManager: RetryManager
    private circuitBreaker: CircuitBreaker
    private requestConfig: AxiosRequestConfig
    private logger?: AppLogger

    /**
     * Creates a new ApiLinterServer HTTP client.
     * @param apiLinterUrl - The base URL of the ApiLinterServer instance
     * @param options - Configuration options
     */
    constructor(
        apiLinterUrl: string,
        options: Partial<ApiLinterClientOptions> = {}
    ) {
        this.apiLinterUrl = apiLinterUrl
        // Only failures of Zally itself are retried and can open the circuit:
        // an invalid specification or a 4xx would fail the same way again.
        this.retryManager = new RetryManager({
            ...options.retryOptions,
            shouldRetry: isUpstreamFailure,
        })
        this.circuitBreaker = new CircuitBreaker({
            ...options.circuitBreakerOptions,
            isFailure: isUpstreamFailure,
            onStateChange: Metrics.recordCircuitBreakerState,
        })
        Metrics.recordCircuitBreakerState(this.circuitBreaker.getState())
        this.requestConfig = {
            timeout: options.timeout || 10000, // 10 seconds default timeout
        }
        this.logger = options.logger
    }

    /**
     * Lists all available rules from the API with resilience features
     * @param isActive - `true` lists only the active rules, `false` only the
     *   inactive ones (sent to Zally as `is_active`); omit it for every rule
     * @param signal - Aborted when the caller gives up: cancels the request
     *   and the retries, and the call fails with RequestCancelledError
     * @returns Promise with an array of Rules
     */
    async listRules(isActive?: boolean, signal?: AbortSignal): Promise<Rule[]> {
        this.logger?.debug('Listing API linting rules', { isActive })

        return this.execute(
            'listRules',
            'listing rules',
            async () => {
                this.logger?.debug(
                    `Making request to ${this.apiLinterUrl}/supported-rules`
                )

                // Zally reads only `is_active`: under any other name the
                // filter is ignored and every rule comes back. It answers
                // 400 to a value that is not a boolean, so leave it out
                // when there is none.
                const query =
                    isActive === undefined ? '' : `?is_active=${isActive}`
                const response = await axios.get(
                    `${this.apiLinterUrl}/supported-rules${query}`,
                    { ...this.requestConfig, signal }
                )

                let rules: Rule[] = []
                // Check if response.data has a rules property and it's an array
                if (
                    response.data &&
                    response.data.rules &&
                    Array.isArray(response.data.rules)
                ) {
                    // Access the rules array properly
                    rules = response.data.rules.map((rule: ZallyRule) => ({
                        ...rule,
                        isActive: rule.is_active,
                    }))
                }

                this.logger?.debug(`Retrieved ${rules.length} rules`)
                return rules
            },
            { signal }
        )
    }

    /**
     * Validates an API specification against the linter's active rules with resilience features
     * @param specContent - The API specification content (OpenAPI/Swagger JSON or YAML)
     * @param ignoreRuleIds - Optional rule IDs (rule codes, e.g. "215") to skip; sent to Zally as `ignore_rules`
     * @param signal - Aborted when the caller gives up: cancels the request
     *   and the retries, and the call fails with RequestCancelledError
     * @returns Promise with validation results containing any issues found
     */
    async validateSpec(
        specContent: string,
        ignoreRuleIds?: string[],
        signal?: AbortSignal
    ): Promise<LinterResult> {
        this.logger?.debug('Validating API specification', {
            specLength: specContent.length,
            ignoreRuleIdsCount: ignoreRuleIds?.length,
        })

        return this.execute(
            'validateSpec',
            'validating specification',
            async () => {
                this.logger?.debug(
                    `Making request to ${this.apiLinterUrl}/api-violations`
                )

                const response = await axios.post(
                    `${this.apiLinterUrl}/api-violations`,
                    {
                        api_definition_string: specContent,
                        ...(ignoreRuleIds && ignoreRuleIds.length > 0
                            ? { ignore_rules: ignoreRuleIds }
                            : {}),
                    },
                    {
                        ...this.requestConfig,
                        signal,
                        headers: {
                            'Content-Type': 'application/json',
                        },
                    }
                )

                const result = this.transformValidationResponse(response.data)
                this.logger?.debug('API validation completed', {
                    violationsCount: result.violations.length,
                })

                return result
            },
            { signal }
        )
    }

    /**
     * Checks that Zally answers, for health checks: a single request to
     * `/supported-rules` with its own timeout, without retries and outside
     * the circuit breaker. A health probe has to get its answer within its
     * own timeout (3 s for the Docker HEALTHCHECK), which the retries alone
     * can exceed, and probing must not change the circuit that protects the
     * tools.
     * @param timeoutMs - Timeout of the request, in ms
     * @throws ApiLinterServerError when Zally does not answer with a 2xx
     */
    async checkAvailability(timeoutMs: number): Promise<void> {
        await this.execute(
            'healthCheck',
            'checking availability',
            async () => {
                await axios.get(
                    `${this.apiLinterUrl}/supported-rules?is_active=true`,
                    { ...this.requestConfig, timeout: timeoutMs }
                )
            },
            { resilient: false }
        )
    }

    /**
     * Runs one request to Zally and maps failures to ApiLinter errors. By
     * default the request runs behind the circuit breaker and the retries;
     * with `resilient: false` it is attempted once, without them. Inside a
     * trace it gets an `apilinter.<operation>` span that groups the HTTP
     * attempts and records how many there were (and the circuit breaker
     * state), and its duration and outcome go to the `apilinter` metrics.
     *
     * Once `signal` aborts, the request in flight is cancelled, no retry
     * starts and the call fails with RequestCancelledError: outcome
     * `cancelled`, not counted by the circuit breaker.
     *
     * Failures are logged at debug level only: the caller logs the outcome
     * of the call once, with the reference it gives the client.
     * @param operation - Operation name, for logs, spans and the resilience helpers
     * @param description - What the request does, for error messages
     * @param request - One attempt of the request
     * @param options.resilient - Use the circuit breaker and retries (default: true)
     * @param options.signal - Aborted when the caller gives up
     */
    private execute<T>(
        operation: string,
        description: string,
        request: () => Promise<T>,
        {
            resilient = true,
            signal,
        }: { resilient?: boolean; signal?: AbortSignal } = {}
    ): Promise<T> {
        return withSpan(
            `apilinter.${operation}`,
            {
                'apilinter.operation': operation,
                ...(resilient
                    ? {
                          'apilinter.circuit_breaker.state':
                              this.circuitBreaker.getState(),
                      }
                    : {}),
            },
            async (span) => {
                const started = performance.now()
                let attempts = 0
                let outcome: Outcome = 'success'
                let errorType: string | undefined
                const attempt = async () => {
                    attempts++
                    try {
                        return await request()
                    } catch (error) {
                        throw this.toApiLinterError(error, description, signal)
                    }
                }
                try {
                    if (!resilient) {
                        signal?.throwIfAborted()
                        return await attempt()
                    }
                    return await this.circuitBreaker.execute(
                        () =>
                            this.retryManager.executeWithRetry(
                                attempt,
                                operation,
                                signal
                            ),
                        operation,
                        signal
                    )
                } catch (error) {
                    const apiLinterError = this.toApiLinterError(
                        error,
                        description,
                        signal
                    )
                    errorType = apiLinterError.name
                    if (apiLinterError instanceof RequestCancelledError) {
                        outcome = 'cancelled'
                    } else if (isUpstreamFailure(apiLinterError)) {
                        outcome = 'failure'
                    } else {
                        outcome = 'rejected'
                    }
                    this.logger?.debug(`Call to Zally ended: ${outcome}`, {
                        operation,
                        attempts,
                        error: apiLinterError.message,
                    })
                    throw apiLinterError
                } finally {
                    span?.setAttribute('apilinter.attempts', attempts)
                    Metrics.recordApiLinterCall(
                        operation,
                        outcome,
                        performance.now() - started,
                        attempts,
                        errorType
                    )
                }
            }
        )
    }

    /**
     * Transforms the raw validation response from the API into a structured LinterResult
     * @param data - The raw response data from the API
     * @returns A structured LinterResult object
     */
    private transformValidationResponse(
        data: ZallyViolationsResponse
    ): LinterResult {
        // Initialize violations array
        const violations: Violation[] = []

        // Initialize violations count map
        const violationsCount = new Map<string, number>()

        // Check if data contains violations
        if (data && Array.isArray(data.violations)) {
            // Transform each violation
            data.violations.forEach((violation: ZallyViolation) => {
                const transformedViolation: Violation = {
                    title: violation.title || 'Unnamed Violation',
                    description: violation.description || '',
                    violation_type: violation.violation_type || 'unknown',
                    rule_link: violation.rule_link || '',
                    paths: Array.isArray(violation.paths)
                        ? violation.paths
                        : [],
                }

                // Add optional line information if available
                if (violation.start_line !== undefined) {
                    transformedViolation.startLine = violation.start_line
                }

                if (violation.end_line !== undefined) {
                    transformedViolation.endLine = violation.end_line
                }

                violations.push(transformedViolation)

                // Update violations count
                const type = transformedViolation.violation_type
                violationsCount.set(type, (violationsCount.get(type) || 0) + 1)
            })
        }

        // Construct and return the LinterResult
        return {
            external_id: data.external_id || '',
            message: data.message || 'API validation completed',
            violations,
            violations_count: violationsCount,
        }
    }

    /**
     * Converts an error from a Zally request, or from the circuit breaker,
     * into an ApiLinter error. ApiLinter errors pass through unchanged.
     * Once the caller's signal is aborted, any error becomes a
     * RequestCancelledError: whatever ended the call, the caller gave up.
     * @param error - The caught error
     * @param operation - What the request does, for the message
     * @param signal - The caller's signal
     */
    private toApiLinterError(
        error: unknown,
        operation: string,
        signal?: AbortSignal
    ): ApiLinterServerError {
        if (signal?.aborted && !(error instanceof RequestCancelledError)) {
            return new RequestCancelledError(`Cancelled when ${operation}`)
        }
        if (error instanceof ApiLinterServerError) {
            return error
        }
        if (error instanceof AxiosError) {
            const status = error.response?.status
            if (status === undefined) {
                // No response: refused, reset, timed out, DNS...
                return new ApiLinterServerNetworkError(
                    `Network error when ${operation}: ${error.code ?? error.message}`
                )
            }
            const syntaxError = zallySyntaxErrorLocation(
                status,
                error.response?.data
            )
            if (syntaxError) {
                return new InvalidSpecificationError(
                    `Invalid specification syntax when ${operation}`,
                    status,
                    syntaxError.line,
                    syntaxError.column
                )
            }
            if (status === 401) {
                return new ApiLinterServerAuthError(
                    `Authentication failed when ${operation}`,
                    status
                )
            }
            if (status === 400) {
                return new ApiLinterServerApiError(
                    `Invalid format: ${error.message}`,
                    status
                )
            }
            return new ApiLinterServerApiError(
                `Request failed when ${operation}: ${error.message}`,
                status
            )
        }

        // The circuit breaker failed the call fast
        if (error instanceof CircuitOpenError) {
            return new ApiLinterServerNetworkError(
                `Service unavailable when ${operation}: ${error.message}`
            )
        }

        return new ApiLinterServerNetworkError(
            `Network error when ${operation}: ${error}`
        )
    }
}

/** SnakeYAML's position marks in Zally error details: `in 'reader', line 2, column 3`. */
const YAML_MARK = /in 'reader', line (\d+), column (\d+)/g

/**
 * Where the YAML/JSON syntax error is, when a Zally response reports one.
 * Zally answers a specification its YAML parser (SnakeYAML) cannot read
 * with a 500 problem whose `detail` carries the parser's position marks;
 * the last mark is where parsing failed. Anything else gives undefined, so
 * a change in Zally's format falls back to treating the 500 as a failure.
 */
export function zallySyntaxErrorLocation(
    status: number,
    body: unknown
): { line: number; column: number } | undefined {
    const detail = (body as { detail?: unknown } | undefined)?.detail
    if (status !== 500 || typeof detail !== 'string') {
        return undefined
    }
    const marks = [...detail.matchAll(YAML_MARK)]
    const last = marks[marks.length - 1]
    return last ? { line: Number(last[1]), column: Number(last[2]) } : undefined
}

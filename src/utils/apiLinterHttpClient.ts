import {
    CircuitBreaker,
    CircuitBreakerOptions,
} from '../circuitbreaker/circuitBreaker'
import { RetryOptions, RetryManager } from '../circuitbreaker/retry'
import { Rule, LinterResult, Violation } from '../models/apiLinter'
import {
    ApiLinterServerApiError,
    ApiLinterServerAuthError,
    ApiLinterServerNetworkError,
} from './errors'
import axios, { AxiosError, AxiosRequestConfig } from 'axios'
import { AppLogger } from './logger'
import { withSpan } from './tracing'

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
        this.retryManager = new RetryManager(options.retryOptions)
        this.circuitBreaker = new CircuitBreaker(options.circuitBreakerOptions)
        this.requestConfig = {
            timeout: options.timeout || 10000, // 10 seconds default timeout
        }
        this.logger = options.logger
    }

    /**
     * Lists all available rules from the API with resilience features
     * @returns Promise with an array of Rules
     */
    async listRules(isActive?: boolean): Promise<Rule[]> {
        this.logger?.debug('Listing API linting rules', { isActive })

        return this.execute('listRules', 'listing rules', async () => {
            this.logger?.debug(
                `Making request to ${this.apiLinterUrl}/supported-rules`
            )

            const response = await axios.get(
                `${this.apiLinterUrl}/supported-rules?isActive=${isActive}`,
                this.requestConfig
            )

            let rules: Rule[] = []
            // Check if response.data has a rules property and it's an array
            if (
                response.data &&
                response.data.rules &&
                Array.isArray(response.data.rules)
            ) {
                // Access the rules array properly
                rules = response.data.rules.map((rule: any) => ({
                    ...rule,
                    isActive: rule.is_active,
                }))
            }

            this.logger?.debug(`Retrieved ${rules.length} rules`)
            return rules
        })
    }

    /**
     * Validates an API specification against the linter's active rules with resilience features
     * @param specContent - The API specification content (OpenAPI/Swagger JSON or YAML)
     * @param ignoreRuleIds - Optional rule IDs (rule codes, e.g. "215") to skip; sent to Zally as `ignore_rules`
     * @returns Promise with validation results containing any issues found
     */
    async validateSpec(
        specContent: string,
        ignoreRuleIds?: string[]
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
            }
        )
    }

    /**
     * Runs one request to Zally behind the circuit breaker and the retries,
     * and maps failures to ApiLinter errors. Inside a trace it gets an
     * `apilinter.<operation>` span that groups the HTTP attempts and records
     * how many there were and the circuit breaker state.
     * @param operation - Operation name, for logs, spans and the resilience helpers
     * @param description - What the request does, for error messages
     * @param request - One attempt of the request
     */
    private execute<T>(
        operation: string,
        description: string,
        request: () => Promise<T>
    ): Promise<T> {
        return withSpan(
            `apilinter.${operation}`,
            {
                'apilinter.operation': operation,
                'apilinter.circuit_breaker.state':
                    this.circuitBreaker.getState(),
            },
            async (span) => {
                let attempts = 0
                try {
                    return await this.circuitBreaker.execute(
                        () =>
                            this.retryManager.executeWithRetry(() => {
                                attempts++
                                return request()
                            }, operation),
                        operation
                    )
                } catch (error) {
                    this.logger?.error(`Error ${description}`, { error })
                    this.handleError(error, description)
                } finally {
                    span?.setAttribute('apilinter.attempts', attempts)
                }
            }
        )
    }

    /**
     * Transforms the raw validation response from the API into a structured LinterResult
     * @param data - The raw response data from the API
     * @returns A structured LinterResult object
     */
    private transformValidationResponse(data: any): LinterResult {
        // Initialize violations array
        const violations: Violation[] = []

        // Initialize violations count map
        const violationsCount = new Map<string, number>()

        // Check if data contains violations
        if (data && Array.isArray(data.violations)) {
            // Transform each violation
            data.violations.forEach((violation: any) => {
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
     * Handle errors thrown during API operations and convert to appropriate error types
     * @param error The caught error
     * @param operation Description of the operation being performed
     * @throws Appropriate ApiLinter error
     */
    private handleError(error: unknown, operation: string): never {
        if (error instanceof AxiosError) {
            const status = error.response?.status
            if (status === 401) {
                throw new ApiLinterServerAuthError(
                    `Authentication failed when ${operation}`,
                    status
                )
            }
            if (status === 400) {
                throw new ApiLinterServerApiError(
                    `Invalid format: ${error.message}`,
                    status
                )
            }
            throw new ApiLinterServerApiError(
                `Request failed when ${operation}: ${error.message}`,
                status
            )
        }

        // If it's an error from our circuit breaker, wrap it
        if (
            error instanceof Error &&
            error.message.includes('Circuit breaker')
        ) {
            throw new ApiLinterServerNetworkError(
                `Service unavailable when ${operation}: ${error.message}`
            )
        }

        throw new ApiLinterServerNetworkError(
            `Network error when ${operation}: ${error}`
        )
    }
}

import { LinterResult, Rule } from '../models/apiLinter'
import { ApiLinterHTTPClient } from '../utils/apiLinterHttpClient'
import { getLogger } from '../utils/logger'
import { isUpstreamFailure } from '../utils/errors'

/**
 * Repository that handles data access to the ApiLinterServer API.
 * Uses the ApiLinterHTTPClient to make API requests.
 */
export class ApiLinterRepository {
    private apiLinterClient: ApiLinterHTTPClient
    private logger = getLogger()

    /**
     * Creates a new ApiLinterServer repository.
     * @param apiLinterClient - The HTTP client to use for ApiLinterServer API calls
     */
    constructor(apiLinterClient: ApiLinterHTTPClient) {
        this.apiLinterClient = apiLinterClient
        this.logger.debug('ApiLinterRepository initialized')
    }

    /**
     * Gets all available rules from the API Linter server
     * @param isActive - Whether to filter for active rules only
     * @returns Promise with an array of Rules
     */
    async getRules(isActive: boolean): Promise<Rule[]> {
        this.logger.debug('Fetching rules from API Linter server', { isActive })

        try {
            const rules = await this.apiLinterClient.listRules(isActive)
            this.logger.debug('Successfully retrieved rules', {
                count: rules.length,
                isActive,
            })
            return rules
        } catch (error) {
            this.logger.error('Error fetching rules from API Linter server', {
                error,
                isActive,
                stack: error instanceof Error ? error.stack : undefined,
            })
            throw error
        }
    }

    /**
     * Checks that the API Linter server answers, with one quick request
     * (no retries, no circuit breaker). For health checks.
     * @param timeoutMs - Timeout of the request, in ms
     */
    async checkAvailability(timeoutMs: number): Promise<void> {
        await this.apiLinterClient.checkAvailability(timeoutMs)
    }

    /**
     * Validates an API specification against the linter's active rules.
     * @param specContent - The API specification content (OpenAPI/Swagger JSON or YAML)
     * @param ignoreRuleIds - Optional rule IDs (rule codes) to skip during validation
     * @returns Promise with validation results containing any issues found
     */
    async validateSpecification(
        specContent: string,
        ignoreRuleIds?: string[]
    ): Promise<LinterResult> {
        this.logger.debug(
            'Validating specification against API Linter server',
            {
                specLength: specContent.length,
                ignoreRuleIdsCount: ignoreRuleIds?.length,
            }
        )

        try {
            const startTime = Date.now()

            const result = await this.apiLinterClient.validateSpec(
                specContent,
                ignoreRuleIds
            )

            const duration = Date.now() - startTime
            this.logger.debug('API Linter validation completed', {
                duration: `${duration}ms`,
                violationsCount: result.violations.length,
            })

            return result
        } catch (error) {
            // Rejected requests (e.g. an invalid specification) are the
            // client's: the HTTP client already logged them as warnings.
            if (isUpstreamFailure(error)) {
                this.logger.error(
                    'Error validating specification with API Linter server',
                    {
                        error,
                        ignoreRuleIdsCount: ignoreRuleIds?.length,
                        stack: error instanceof Error ? error.stack : undefined,
                    }
                )
            }
            throw error
        }
    }
}

import { LinterResult, Rule } from '../models/apiLinter'
import { ApiLinterHTTPClient } from '../utils/apiLinterHttpClient'
import { getLogger } from '../utils/logger'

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
     * @param signal - Aborted when the caller gives up
     * @returns Promise with an array of Rules
     */
    async getRules(isActive: boolean, signal?: AbortSignal): Promise<Rule[]> {
        this.logger.debug('Fetching rules from API Linter server', { isActive })

        try {
            const rules = await this.apiLinterClient.listRules(isActive, signal)
            this.logger.debug('Successfully retrieved rules', {
                count: rules.length,
                isActive,
            })
            return rules
        } catch (error) {
            // Debug only: the MCP layer logs the failure once, with the
            // reference it gives the client.
            this.logger.debug('Error fetching rules from API Linter server', {
                error: error instanceof Error ? error.message : error,
                isActive,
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
     * @param signal - Aborted when the caller gives up
     * @returns Promise with validation results containing any issues found
     */
    async validateSpecification(
        specContent: string,
        ignoreRuleIds?: string[],
        signal?: AbortSignal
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
                ignoreRuleIds,
                signal
            )

            const duration = Date.now() - startTime
            this.logger.debug('API Linter validation completed', {
                duration: `${duration}ms`,
                violationsCount: result.violations.length,
            })

            return result
        } catch (error) {
            // Debug only: the MCP layer logs the failure once, with the
            // reference it gives the client.
            this.logger.debug(
                'Error validating specification with API Linter server',
                {
                    error: error instanceof Error ? error.message : error,
                    ignoreRuleIdsCount: ignoreRuleIds?.length,
                }
            )
            throw error
        }
    }
}

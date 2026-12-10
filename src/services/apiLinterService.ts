import { LinterResult, Rule, Violation } from '../models/apiLinter'
import { ApiLinterRepository } from '../repositories/apiLinterRepository'
import { AppLogger } from '../utils/logger'
import { RequestCancelledError } from '../utils/errors'

/** An upstream request that concurrent callers share. */
interface SharedRequest<T> {
    promise: Promise<T>
    /** Cancels the request: only once no caller waits for it any more. */
    controller: AbortController
    /** Callers still waiting for the result. */
    waiters: number
}

/** A group of violations in {@link ApiLinterService.formatLinterResults}. */
interface ViolationGroup {
    /** The `violation_type` of the group, in upper case. */
    type: string
    icon: string
    /** What `count` violations of the group are called. */
    label: (count: number) => string
}

const plural = (word: string, count: number) => (count > 1 ? `${word}s` : word)

/** The violation types Zally defines, most severe first. */
const VIOLATION_GROUPS: readonly ViolationGroup[] = [
    {
        type: 'MUST',
        icon: '🔴',
        label: (n) => `MUST ${plural('violation', n)}`,
    },
    {
        type: 'SHOULD',
        icon: '🟠',
        label: (n) => `SHOULD ${plural('violation', n)}`,
    },
    {
        type: 'MAY',
        icon: '🟡',
        label: (n) => `MAY ${plural('violation', n)}`,
    },
    { type: 'HINT', icon: '🔵', label: (n) => plural('HINT', n) },
]

/** Violations without a type, or with a type Zally does not define. */
const OTHER_VIOLATIONS: ViolationGroup = {
    type: 'OTHER',
    icon: '⚪',
    label: (n) => `other ${plural('violation', n)}`,
}

export interface ApiLinterServiceOptions {
    /**
     * How long {@link ApiLinterService.getCachedLintingRules} keeps the rule
     * set, in ms. 0 (the default) disables the cache.
     */
    rulesCacheTtlMs?: number
}

/**
 * Service that provides business logic for ApiLinterServer operations.
 * Handles data formatting and communicates with the ApiLinterServer repository.
 */
export class ApiLinterService {
    private apiLinterRepository: ApiLinterRepository
    private logger: AppLogger
    /** How long the rule set is cached for MCP clients, in ms (0: no cache). */
    readonly rulesCacheTtlMs: number
    private rulesCache?: { rules: Rule[]; expiresAt: number }
    private rulesInFlight?: SharedRequest<Rule[]>

    /**
     * Creates a new ApiLinterServer service.
     * @param apiLinterRepository - The repository to use for ApiLinterServer API calls
     * @param logger - The application logger
     * @param options - Rule cache settings
     */
    constructor(
        apiLinterRepository: ApiLinterRepository,
        logger: AppLogger,
        options: ApiLinterServiceOptions = {}
    ) {
        this.apiLinterRepository = apiLinterRepository
        this.logger = logger
        this.rulesCacheTtlMs = options.rulesCacheTtlMs ?? 0
        this.logger.debug('ApiLinterService initialized')
    }

    /**
     * Validates an API specification against all active linting rules
     * @param specContent - The API specification content (OpenAPI/Swagger JSON or YAML)
     * @param signal - Aborted when the caller gives up
     * @returns Promise with validation results containing any issues found
     */
    async validateSpecification(
        specContent: string,
        signal?: AbortSignal
    ): Promise<LinterResult> {
        this.logger.info('Validating API specification against active rules')
        this.logger.debug('Specification length', {
            length: specContent.length,
        })

        try {
            // Attempt to detect the OpenAPI version from the content
            const openApiVersion = this.detectOpenApiVersion(specContent)
            this.logger.debug('Detected OpenAPI version', { openApiVersion })

            const result = await this.apiLinterRepository.validateSpecification(
                specContent,
                undefined,
                signal
            )

            // Log violation summary by type
            const violationSummary: Record<string, number> = {}
            result.violations_count.forEach((count, type) => {
                violationSummary[type] = count
            })

            this.logger.info('API validation completed successfully', {
                violationsCount: result.violations.length,
                violationsByType: violationSummary,
                externalId: result.external_id,
            })

            return result
        } catch (error) {
            // Debug only: the MCP layer logs the failure once, with the
            // reference it gives the client.
            this.logger.debug('Error validating API specification', {
                error: error instanceof Error ? error.message : error,
            })
            throw error
        }
    }

    /**
     * Validates an API specification against all active linting rules except
     * the given ones
     * @param specContent - The API specification content (OpenAPI/Swagger JSON or YAML)
     * @param ignoreRuleIds - Rule IDs (rule codes, e.g. "215") to skip
     * @param signal - Aborted when the caller gives up
     * @returns Promise with validation results containing any issues found
     */
    async validateSpecificationIgnoringRules(
        specContent: string,
        ignoreRuleIds: string[],
        signal?: AbortSignal
    ): Promise<LinterResult> {
        this.logger.info('Validating API specification ignoring rules', {
            ignoredRuleCount: ignoreRuleIds.length,
        })

        this.logger.debug('Validation details', {
            specLength: specContent.length,
            ignoreRuleIds,
        })

        try {
            const result = await this.apiLinterRepository.validateSpecification(
                specContent,
                ignoreRuleIds,
                signal
            )

            // Log areas with most violations
            const pathViolations = this.analyzeViolationPaths(result.violations)

            this.logger.info(
                'API validation ignoring rules completed successfully',
                {
                    violationsCount: result.violations.length,
                    topViolationPaths: pathViolations.slice(0, 3), // Top 3 paths with violations
                    externalId: result.external_id,
                }
            )

            return result
        } catch (error) {
            // Debug only: the MCP layer logs the failure once, with the
            // reference it gives the client.
            this.logger.debug('Error validating API specification', {
                error: error instanceof Error ? error.message : error,
                ignoredRuleCount: ignoreRuleIds.length,
            })
            throw error
        }
    }

    /**
     * Gets the active linting rules
     * @param signal - Aborted when the caller gives up
     * @returns Promise with an array of Rules
     */
    async getLintingRules(signal?: AbortSignal): Promise<Rule[]> {
        this.logger.info('Getting linting rules')

        try {
            const rules = await this.apiLinterRepository.getRules(true, signal)

            // Group rules by type for better insights
            const rulesByType: Record<string, number> = {}
            rules.forEach((rule) => {
                rulesByType[rule.type] = (rulesByType[rule.type] || 0) + 1
            })

            this.logger.info('Retrieved linting rules successfully', {
                count: rules.length,
                rulesByType,
            })

            return rules
        } catch (error) {
            // Debug only: the MCP layer logs the failure once, with the
            // reference it gives the client.
            this.logger.debug('Error getting linting rules', {
                error: error instanceof Error ? error.message : error,
            })
            throw error
        }
    }

    /**
     * Checks that the API Linter answers, for health checks: one request
     * with the given timeout, without retries and outside the circuit
     * breaker, so a check never takes longer than `timeoutMs`.
     * @param timeoutMs - Timeout of the request, in ms
     * @throws ApiLinterServerError when the API Linter does not answer
     */
    async checkAvailability(timeoutMs: number): Promise<void> {
        await this.apiLinterRepository.checkAvailability(timeoutMs)
    }

    /**
     * Gets the active rules for MCP clients (tools and resources), cached
     * for `rulesCacheTtlMs`: Zally's rule set only changes when it is
     * redeployed, and listing it on every call would multiply upstream
     * requests. Concurrent callers share one upstream request, and failures
     * are not cached. Health checks use {@link checkAvailability}, which
     * always asks Zally.
     * @param signal - Aborted when the caller gives up. The caller stops
     *   waiting at once (RequestCancelledError); the shared request is
     *   cancelled only when every caller waiting for it has given up.
     */
    async getCachedLintingRules(signal?: AbortSignal): Promise<Rule[]> {
        if (this.rulesCache && Date.now() < this.rulesCache.expiresAt) {
            return this.rulesCache.rules
        }
        if (signal?.aborted) {
            throw new RequestCancelledError('Cancelled when listing rules')
        }

        let shared = this.rulesInFlight
        if (!shared) {
            const controller = new AbortController()
            const created: SharedRequest<Rule[]> = {
                controller,
                waiters: 0,
                promise: this.getLintingRules(controller.signal)
                    .then((rules) => {
                        if (this.rulesCacheTtlMs > 0) {
                            this.rulesCache = {
                                rules,
                                expiresAt: Date.now() + this.rulesCacheTtlMs,
                            }
                        }
                        return rules
                    })
                    .finally(() => {
                        if (this.rulesInFlight === created) {
                            this.rulesInFlight = undefined
                        }
                    }),
            }
            shared = this.rulesInFlight = created
        }
        return this.waitFor(shared, signal)
    }

    /**
     * Waits for a shared request until it settles or `signal` aborts. The
     * last waiter to give up cancels the request, and a request being
     * cancelled is not handed to new callers.
     */
    private waitFor<T>(
        shared: SharedRequest<T>,
        signal?: AbortSignal
    ): Promise<T> {
        shared.waiters++
        return new Promise<T>((resolve, reject) => {
            let waiting = true
            /** Stops waiting, once; false if it already had. */
            const leave = () => {
                if (!waiting) return false
                waiting = false
                shared.waiters--
                signal?.removeEventListener('abort', onAbort)
                return true
            }
            const onAbort = () => {
                if (!leave()) return
                if (shared.waiters === 0) {
                    if (this.rulesInFlight === shared) {
                        this.rulesInFlight = undefined
                    }
                    shared.controller.abort()
                }
                reject(
                    new RequestCancelledError('Cancelled when listing rules')
                )
            }
            signal?.addEventListener('abort', onAbort, { once: true })
            shared.promise.then(
                (value) => {
                    if (leave()) resolve(value)
                },
                (error) => {
                    if (leave()) reject(error)
                }
            )
        })
    }

    /**
     * Formats validation results for display
     * @param results - The validation results to format
     * @returns Formatted validation results as a string
     */
    formatLinterResults(results: LinterResult): string {
        this.logger.debug('Formatting linter results', {
            violationsCount: results.violations.length,
        })

        // Check if there are no violations
        if (results.violations.length === 0) {
            this.logger.debug('No violations found in results')
            return '✅ API Specification is valid! No issues found.'
        }

        // Group violations by type. Every violation lands in exactly one
        // group, so the listing always matches the count in the header: a
        // missing or unknown type goes to "other".
        const byType = new Map<string, Violation[]>(
            VIOLATION_GROUPS.map((group) => [group.type, []])
        )
        const other: Violation[] = []
        for (const violation of results.violations) {
            const type = violation.violation_type?.toUpperCase() ?? ''
            const group = byType.get(type) ?? other
            group.push(violation)
        }
        const groups = [
            ...VIOLATION_GROUPS.map((group) => ({
                ...group,
                violations: byType.get(group.type) ?? [],
            })),
            { ...OTHER_VIOLATIONS, violations: other },
        ]

        this.logger.debug(
            'Violations grouped by type',
            Object.fromEntries(
                groups.map(({ type, violations }) => [type, violations.length])
            )
        )

        // A header with the total number of issues, then each non-empty
        // group: its count, then its violations
        let output = `❌ Found ${results.violations.length} issues in API specification:\n\n`
        output += groups
            .filter(({ violations }) => violations.length > 0)
            .map(
                ({ icon, label, violations }) =>
                    `${icon} ${violations.length} ${label(violations.length)}\n` +
                    violations
                        .map((violation, index) =>
                            this.formatViolation(violation, index + 1)
                        )
                        .join('')
            )
            .join('\n')

        // Add timestamp
        output += `\nValidation timestamp: ${new Date().toISOString()}`

        this.logger.debug('Formatted results generated', {
            resultLength: output.length,
        })
        return output
    }

    /**
     * Formats a violation for display
     * @param violation - The violation to format
     * @param index - The violation number for display
     * @returns Formatted violation as a string
     */
    private formatViolation(violation: Violation, index: number): string {
        let location = ''

        if (violation.paths && violation.paths.length > 0) {
            location = `at ${violation.paths[0]}`
        } else if (violation.startLine) {
            location = `at line ${violation.startLine}${violation.endLine ? `-${violation.endLine}` : ''}`
        }

        return `  ${index}. [${violation.title}] ${violation.description} ${location}\n`
    }

    /**
     * Analyze violation paths to identify which parts of the API have the most issues
     * @param violations - Array of violations from validation results
     * @returns Array of paths with violation counts, sorted by count
     */
    private analyzeViolationPaths(
        violations: Violation[]
    ): Array<{ path: string; count: number }> {
        // Create a map to count violations by path
        const pathCountMap: Record<string, number> = {}

        // Increment count for each path
        violations.forEach((violation) => {
            if (violation.paths && violation.paths.length > 0) {
                violation.paths.forEach((path) => {
                    pathCountMap[path] = (pathCountMap[path] || 0) + 1
                })
            }
        })

        // Convert map to array of objects
        const pathCounts = Object.entries(pathCountMap).map(
            ([path, count]) => ({
                path,
                count,
            })
        )

        // Sort by count (descending)
        return pathCounts.sort((a, b) => b.count - a.count)
    }

    /**
     * Attempts to detect OpenAPI version from specification content
     * @param specContent - The API specification content
     * @returns Detected version string or 'unknown'
     */
    private detectOpenApiVersion(specContent: string): string {
        try {
            // Check if content is JSON
            if (specContent.trim().startsWith('{')) {
                const parsed = JSON.parse(specContent)

                // Check for OpenAPI 3.x
                if (parsed.openapi) {
                    return parsed.openapi
                }

                // Check for Swagger 2.0
                if (parsed.swagger) {
                    return parsed.swagger
                }
            }
            // Check if content is YAML
            else {
                // Simple regex check for YAML format openapi or swagger version
                const openapiMatch = specContent.match(
                    /openapi:\s*['"]?(\d+\.\d+\.?\d*)['"]?/i
                )
                if (openapiMatch && openapiMatch[1]) {
                    return openapiMatch[1]
                }

                const swaggerMatch = specContent.match(
                    /swagger:\s*['"]?(\d+\.\d+\.?\d*)['"]?/i
                )
                if (swaggerMatch && swaggerMatch[1]) {
                    return swaggerMatch[1]
                }
            }
        } catch (error) {
            this.logger.debug('Error detecting OpenAPI version', { error })
        }

        return 'unknown'
    }
}

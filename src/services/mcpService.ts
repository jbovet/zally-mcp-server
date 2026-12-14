import { randomUUID } from 'crypto'
import {
    McpServer,
    CallToolResult,
    ProtocolError,
    ProtocolErrorCode,
    ResourceNotFoundError,
    ResourceTemplate,
} from '@modelcontextprotocol/server'
import { z } from 'zod'
import { ApiLinterService } from './apiLinterService'
import { AppLogger } from '../utils/logger'
import { Metrics } from '../utils/metrics'
import {
    isUpstreamFailure,
    RequestCancelledError,
    toPublicErrorMessage,
} from '../utils/errors'
import { LinterResult, Rule, Violation } from '../models/apiLinter'
import { VERSION } from '../version'

/** Metadata the server advertises to clients (initialize / server/discover). */
export const SERVER_INFO = {
    name: 'ApiLinterServer-Integration',
    title: 'API Linter (Zally)',
    version: VERSION,
}

/** Every tool only reads from the API Linter: none changes any state. */
const READ_ONLY_ANNOTATIONS = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
}

/**
 * What each Zally rule type means, most severe first. The types are the
 * RFC 2119 keywords of the API guidelines that Zally checks.
 */
export const RULE_TYPE_DESCRIPTIONS: ReadonlyMap<string, string> = new Map([
    ['MUST', 'Rules an API must follow: every violation has to be fixed'],
    [
        'SHOULD',
        'Rules an API should follow, unless there is a good reason not to',
    ],
    ['MAY', 'Optional practices that the guidelines allow'],
    ['HINT', 'Advice that goes beyond the guidelines'],
])

/** Description of a rule type, for get_rule_categories. */
export function describeRuleType(type: string): string {
    return (
        RULE_TYPE_DESCRIPTIONS.get(type.toUpperCase()) ??
        `Rules of type ${type}`
    )
}

/** Sort key of a rule type: by severity, types Zally does not define last. */
function ruleTypeRank(type: string): number {
    const rank = [...RULE_TYPE_DESCRIPTIONS.keys()].indexOf(type.toUpperCase())
    return rank === -1 ? RULE_TYPE_DESCRIPTIONS.size : rank
}

/** URI of the resource listing every rule. */
export const RULES_URI = 'zally://rules'

/** URI of the resource for the rules with one code. */
export const ruleUri = (code: string) =>
    `${RULES_URI}/${encodeURIComponent(code)}`

/**
 * Rules grouped by code, in the order Zally lists them. A code usually names
 * one rule, but Zally can run several rule sets that reuse guideline numbers:
 * one Zally image has both a MUST and a SHOULD rule 105, for example.
 */
export function groupRulesByCode(rules: Rule[]): Map<string, Rule[]> {
    const groups = new Map<string, Rule[]>()
    for (const rule of rules) {
        const group = groups.get(rule.code)
        if (group) {
            group.push(rule)
        } else {
            groups.set(rule.code, [rule])
        }
    }
    return groups
}

/** The `resources/list` entry for the rules with one code. */
export function ruleResourceEntry(code: string, rules: Rule[]) {
    const titles = [...new Set(rules.map((rule) => rule.title))]
    const types = [...new Set(rules.map((rule) => rule.type).filter(Boolean))]
    let description: string
    if (rules.length === 1) {
        description = types.length ? `${types[0]} rule ${code}` : `Rule ${code}`
    } else {
        description =
            `${rules.length} rules with code ${code}` +
            (types.length ? `: ${types.join(', ')}` : '')
    }
    return {
        uri: ruleUri(code),
        name: `rule-${code}`,
        title: titles.join(' / '),
        description,
        mimeType: 'text/markdown',
    }
}

/** Markdown view of one rule, for the `zally://rules/{code}` resource. */
export function formatRuleMarkdown(rule: Rule): string {
    const lines = [`# ${rule.title}`, '', `- Code: ${rule.code}`]
    if (rule.type) {
        lines.push(`- Type: ${rule.type}`)
    }
    if (rule.isActive !== undefined) {
        lines.push(`- Active: ${rule.isActive ? 'yes' : 'no'}`)
    }
    if (rule.url) {
        lines.push(`- Guideline: ${rule.url}`)
    }
    return lines.join('\n') + '\n'
}

// ---------------------------------------------------------------------------
// Tool output schemas (returned to the client as `structuredContent`)
// ---------------------------------------------------------------------------

const violationSchema = z.object({
    title: z.string().describe('Title of the rule that is violated'),
    description: z.string().optional().describe('What is wrong'),
    violationType: z
        .string()
        .optional()
        .describe('Severity: MUST, SHOULD, MAY or HINT'),
    ruleLink: z.string().optional().describe('Link to the rule guideline'),
    paths: z
        .array(z.string())
        .optional()
        .describe('JSON pointers to the offending parts of the specification'),
    startLine: z
        .number()
        .optional()
        .describe('First line of the violation, when known'),
    endLine: z
        .number()
        .optional()
        .describe('Last line of the violation, when known'),
})

const validationOutputSchema = z.object({
    violationsCount: z.number().int().describe('Number of violations'),
    violations: z.array(violationSchema),
})

const ruleSchema = z.object({
    code: z.string().describe('Rule code, e.g. "215"'),
    title: z.string(),
    type: z.string().optional().describe('Severity: MUST, SHOULD, MAY or HINT'),
    url: z.string().optional().describe('Link to the rule guideline'),
    isActive: z.boolean().optional(),
})

const listRulesOutputSchema = z.object({
    count: z.number().int().describe('Number of rules'),
    rules: z.array(ruleSchema),
})

const severityBreakdownSchema = z.object({
    must: z.number().int(),
    should: z.number().int(),
    may: z.number().int(),
    hint: z.number().int(),
})

const qualityScoreOutputSchema = z.object({
    value: z
        .number()
        .describe(
            'Score from 0 to 10: 10 without violations, 7 without MUST ' +
                'violations, 5 with 1 to 10 MUST violations, 2 with more'
        ),
    rating: z.enum(['Critical', 'Poor', 'Good', 'Perfect']),
    breakdown: severityBreakdownSchema.describe('Violations by severity'),
    totalViolations: z.number().int(),
    goalAchieved: z
        .boolean()
        .describe('Whether the specification has no violations'),
})

const categoriesOutputSchema = z.object({
    count: z.number().int().describe('Number of categories'),
    categories: z.array(
        z.object({
            name: z
                .string()
                .describe('Rule severity: MUST, SHOULD, MAY or HINT'),
            description: z.string(),
            ruleCount: z
                .number()
                .int()
                .describe('Number of rules in the category'),
        })
    ),
})

type SeverityBreakdown = z.infer<typeof severityBreakdownSchema>
type QualityScore = z.infer<typeof qualityScoreOutputSchema>

/** `null` from the backend becomes `undefined`, so optional schema fields validate. */
const opt = <T>(value: T | null | undefined): T | undefined =>
    value === null ? undefined : value

/** A rule as tools and resources return it. */
const toRuleOutput = (rule: Rule) => ({
    code: rule.code,
    title: rule.title,
    type: opt(rule.type),
    url: opt(rule.url),
    isActive: opt(rule.isActive),
})

/**
 * Service that defines the Model Context Protocol surface (tools and prompts)
 * of the API Linter integration.
 *
 * MCP SDK v2 serves every HTTP request with a fresh server instance, so this
 * service is a factory: `createServer()` builds a new, fully registered
 * `McpServer` each time it is called.
 */
export class McpService {
    private apiLinterService: ApiLinterService
    private logger: AppLogger

    /**
     * Creates a new MCP service.
     * @param apiLinterService - The ApiLinterServer service to use for API calls
     * @param logger - The application logger
     */
    constructor(apiLinterService: ApiLinterService, logger: AppLogger) {
        this.apiLinterService = apiLinterService
        this.logger = logger
    }

    /**
     * Builds a new MCP server instance with all tools and prompts registered.
     * Called once per request by the HTTP handler.
     * @returns A fresh MCP server instance
     */
    createServer(): McpServer {
        const server = new McpServer(SERVER_INFO, {
            // MCP spans (`tools/call validate_api_specification`, ...) and the
            // mcp.server.operation.duration metric, following the MCP semantic
            // conventions. No-op unless OpenTelemetry is started (./telemetry).
            openTelemetry: true,
            instructions:
                'Lints OpenAPI/Swagger specifications against the API Linter (Zally) rule set. ' +
                'Use validate_api_specification to list violations and calculate_api_quality_score for a 0-10 maturity score.',
        })

        this.registerTools(server)
        this.registerResources(server)
        this.registerPrompts(server)
        return server
    }

    /**
     * Gets the (cached) rule set for a resource request. Failures become a
     * protocol error with a public message and a reference to the log entry,
     * like tool errors.
     * @param signal - The MCP request's signal: aborted when the client
     *   cancels the request or disconnects
     */
    private async loadRules(
        operation: string,
        signal: AbortSignal
    ): Promise<Rule[]> {
        try {
            return await this.apiLinterService.getCachedLintingRules(signal)
        } catch (error) {
            const reference = randomUUID()
            if (error instanceof RequestCancelledError) {
                this.logger.info(`${operation} cancelled`, {
                    requestId: reference,
                })
            } else {
                this.logger.error(`Error in ${operation}`, {
                    requestId: reference,
                    errorType: error instanceof Error ? error.name : undefined,
                    error:
                        error instanceof Error ? error.message : String(error),
                    stack: error instanceof Error ? error.stack : undefined,
                })
            }
            throw new ProtocolError(
                ProtocolErrorCode.InternalError,
                `${operation} failed: ${toPublicErrorMessage(error)} (reference: ${reference})`
            )
        }
    }

    /**
     * Registers the rule set as MCP resources: context a user or host can
     * attach, where the tools are for the model to call.
     */
    private registerResources(server: McpServer): void {
        // Rules change only when Zally is redeployed, so clients on
        // 2026-07-28 may cache reads as long as this server does.
        const cacheHint = {
            ttlMs: this.apiLinterService.rulesCacheTtlMs,
            cacheScope: 'public' as const,
        }

        server.registerResource(
            'rules',
            RULES_URI,
            {
                title: 'API Linter rules',
                description:
                    'Every active API Linter (Zally) rule: code, title, type (MUST, SHOULD, MAY, HINT) and guideline URL',
                mimeType: 'application/json',
                cacheHint,
            },
            async (uri, ctx) => {
                const rules = await this.loadRules(
                    'Reading rules',
                    ctx.mcpReq.signal
                )
                return {
                    contents: [
                        {
                            uri: uri.href,
                            mimeType: 'application/json',
                            text: JSON.stringify(
                                {
                                    count: rules.length,
                                    rules: rules.map(toRuleOutput),
                                },
                                null,
                                2
                            ),
                        },
                    ],
                }
            }
        )

        server.registerResource(
            'rule',
            new ResourceTemplate(`${RULES_URI}/{code}`, {
                // Listing must not fail the whole resources/list (which also
                // carries zally://rules) when Zally is down.
                list: async (ctx) => {
                    try {
                        const rules =
                            await this.apiLinterService.getCachedLintingRules(
                                ctx.mcpReq.signal
                            )
                        // One entry per URI: rules that share a code share it
                        return {
                            resources: Array.from(
                                groupRulesByCode(rules),
                                ([code, group]) =>
                                    ruleResourceEntry(code, group)
                            ),
                        }
                    } catch (error) {
                        // A cancelled listing gets no answer: nothing to report
                        if (!(error instanceof RequestCancelledError)) {
                            this.logger.warn('Could not list rule resources', {
                                error:
                                    error instanceof Error
                                        ? error.message
                                        : String(error),
                            })
                        }
                        return { resources: [] }
                    }
                },
                complete: {
                    code: async (value) => {
                        try {
                            const rules =
                                await this.apiLinterService.getCachedLintingRules()
                            return [...groupRulesByCode(rules).keys()].filter(
                                (code) => code.startsWith(value)
                            )
                        } catch {
                            return []
                        }
                    },
                },
            }),
            {
                title: 'API Linter rule',
                description:
                    'The API Linter (Zally) rules with a code, each with a link to its guideline. ' +
                    'A code usually names one rule; when rule sets reuse a guideline number, it names all of them',
                mimeType: 'text/markdown',
                cacheHint,
            },
            async (uri, variables, ctx) => {
                const code = [variables.code].flat()[0] ?? ''
                const rules = await this.loadRules(
                    'Reading rule',
                    ctx.mcpReq.signal
                )
                const matching = rules.filter(
                    (candidate) => candidate.code === code
                )
                if (matching.length === 0) {
                    throw new ResourceNotFoundError(
                        uri.href,
                        `Unknown rule code: ${code}`
                    )
                }
                // Every rule with the code, one Markdown section each
                return {
                    contents: [
                        {
                            uri: uri.href,
                            mimeType: 'text/markdown',
                            text: matching.map(formatRuleMarkdown).join('\n'),
                        },
                    ],
                }
            }
        )
    }

    /**
     * Runs a tool handler with shared logging, metrics and error handling.
     * Errors are returned as tool execution errors (`isError: true`), so the
     * model can see them and react, instead of protocol errors.
     *
     * Each call logs its outcome once: a failure at error level with the
     * reference the client gets, a rejection as a warning, a cancellation
     * (the client cancelled the request or disconnected, or the server
     * aborted it on shutdown) at info level, with the `cancelled` outcome.
     */
    private async runTool(
        toolName: string,
        details: Record<string, unknown>,
        handler: () => Promise<CallToolResult>
    ): Promise<CallToolResult> {
        const requestId = randomUUID()
        const startTime = Date.now()
        this.logger.info(`Handling ${toolName} tool request`, {
            requestId,
            ...details,
        })

        try {
            const result = await handler()
            Metrics.recordMcpTool(toolName, 'success', Date.now() - startTime)
            this.logger.info(`${toolName} completed successfully`, {
                requestId,
            })
            return result
        } catch (error) {
            const cancelled = error instanceof RequestCancelledError
            const upstreamFailure = !cancelled && isUpstreamFailure(error)
            // A refused request (e.g. an invalid specification) is the
            // caller's problem, and a cancelled one says nothing about the
            // linter: keep both out of the error rate
            Metrics.recordMcpTool(
                toolName,
                cancelled
                    ? 'cancelled'
                    : upstreamFailure
                      ? 'failure'
                      : 'rejected',
                Date.now() - startTime
            )
            if (cancelled) {
                this.logger.info(`${toolName} cancelled`, { requestId })
            } else if (upstreamFailure) {
                this.logger.error(`Error in ${toolName}`, {
                    requestId,
                    errorType: error instanceof Error ? error.name : undefined,
                    error:
                        error instanceof Error ? error.message : String(error),
                    stack: error instanceof Error ? error.stack : undefined,
                })
            } else {
                // The request was rejected (e.g. an invalid specification).
                this.logger.warn(`${toolName} request rejected`, {
                    requestId,
                    error: (error as Error).message,
                })
            }
            // Internal details stay in the logs; the reference ties the
            // client's error to the log entry.
            return {
                content: [
                    {
                        type: 'text',
                        text: `${toolName} failed: ${toPublicErrorMessage(error)} (reference: ${requestId})`,
                    },
                ],
                isError: true,
            }
        }
    }

    /**
     * Lints a specification with every active rule except the ignored ones.
     * @param ignoreRuleCodes - Rule codes to ignore, without duplicates
     * @param signal - The MCP request's signal: aborted when the client
     *   cancels the request or disconnects
     */
    private lint(
        spec: string,
        ignoreRuleCodes: string[],
        signal: AbortSignal
    ): Promise<LinterResult> {
        return ignoreRuleCodes.length > 0
            ? this.apiLinterService.validateSpecificationIgnoringRules(
                  spec,
                  ignoreRuleCodes,
                  signal
              )
            : this.apiLinterService.validateSpecification(spec, signal)
    }

    /**
     * Registers all MCP tools for API Linter integration.
     */
    private registerTools(server: McpServer): void {
        server.registerTool(
            'validate_api_specification',
            {
                title: 'Validate API specification',
                description:
                    'Validates an API specification (OpenAPI/Swagger) against API Linter rules',
                inputSchema: z.object({
                    spec: z
                        .string()
                        .describe('API specification in JSON or YAML format'),
                    ignoreRuleCodes: z
                        .array(z.string())
                        .optional()
                        .describe(
                            'Rule codes to ignore during validation (the `code` values returned by list_rules, e.g. "215")'
                        ),
                    ruleIds: z
                        .array(z.string())
                        .optional()
                        .describe('Deprecated: use ignoreRuleCodes.')
                        .meta({ deprecated: true }),
                }),
                outputSchema: validationOutputSchema,
                annotations: READ_ONLY_ANNOTATIONS,
            },
            async ({ spec, ignoreRuleCodes, ruleIds }, ctx) => {
                if (ruleIds?.length) {
                    this.logger.warn(
                        'validate_api_specification received deprecated ruleIds; use ignoreRuleCodes',
                        { ruleIds }
                    )
                }
                // Accept both names while ruleIds is deprecated.
                const ignored = [
                    ...new Set([
                        ...(ignoreRuleCodes ?? []),
                        ...(ruleIds ?? []),
                    ]),
                ]

                return this.runTool(
                    'validate_api_specification',
                    {
                        specLength: spec.length,
                        ignoredRuleCount: ignored.length,
                    },
                    async () => {
                        const results = await this.lint(
                            spec,
                            ignored,
                            ctx.mcpReq.signal
                        )

                        const structured = {
                            violationsCount: results.violations.length,
                            violations: results.violations.map(toViolation),
                        }

                        return {
                            content: [
                                {
                                    type: 'text',
                                    text: `Validation completed. Found ${results.violations.length} issues.`,
                                },
                                {
                                    type: 'text',
                                    text: this.apiLinterService.formatLinterResults(
                                        results
                                    ),
                                },
                            ],
                            structuredContent: structured,
                        }
                    }
                )
            }
        )

        server.registerTool(
            'list_rules',
            {
                title: 'List API Linter rules',
                description: 'Lists all available API Linter rules',
                outputSchema: listRulesOutputSchema,
                annotations: READ_ONLY_ANNOTATIONS,
            },
            async (ctx) =>
                this.runTool('list_rules', {}, async () => {
                    const rules =
                        await this.apiLinterService.getCachedLintingRules(
                            ctx.mcpReq.signal
                        )
                    const structured = {
                        count: rules.length,
                        rules: rules.map(toRuleOutput),
                    }

                    return {
                        content: [
                            {
                                type: 'text',
                                text:
                                    `Found ${rules.length} rules.\n` +
                                    rules
                                        .map(
                                            (rule) =>
                                                `Rule: ${rule.title} (code: ${rule.code}) - ${rule.url}`
                                        )
                                        .join('\n'),
                            },
                        ],
                        structuredContent: structured,
                    }
                })
        )

        server.registerTool(
            'calculate_api_quality_score',
            {
                title: 'Calculate API quality score',
                description:
                    'Calculates a quality score (0-10) for an API specification based on violation severity. ' +
                    'Violations of the rules in ignoreRuleCodes do not count',
                inputSchema: z.object({
                    spec: z
                        .string()
                        .describe('API specification in JSON or YAML format'),
                    ignoreRuleCodes: z
                        .array(z.string())
                        .optional()
                        .describe(
                            'Rule codes to leave out of the score (the `code` values returned by list_rules, e.g. "215")'
                        ),
                }),
                outputSchema: qualityScoreOutputSchema,
                annotations: READ_ONLY_ANNOTATIONS,
            },
            async ({ spec, ignoreRuleCodes }, ctx) => {
                const ignored = [...new Set(ignoreRuleCodes ?? [])]
                return this.runTool(
                    'calculate_api_quality_score',
                    {
                        specLength: spec.length,
                        ignoredRuleCount: ignored.length,
                    },
                    async () => {
                        const results = await this.lint(
                            spec,
                            ignored,
                            ctx.mcpReq.signal
                        )
                        const score = calculateQualityScore(results.violations)
                        this.logger.debug('Quality score calculated', {
                            score,
                        })

                        return {
                            content: [
                                {
                                    type: 'text',
                                    text: formatQualityScore(score),
                                },
                            ],
                            structuredContent: score,
                        }
                    }
                )
            }
        )

        server.registerTool(
            'get_rule_categories',
            {
                title: 'Get rule categories',
                description:
                    'Get available rule categories and their descriptions',
                outputSchema: categoriesOutputSchema,
                annotations: READ_ONLY_ANNOTATIONS,
            },
            async (ctx) =>
                this.runTool('get_rule_categories', {}, async () => {
                    const rules =
                        await this.apiLinterService.getCachedLintingRules(
                            ctx.mcpReq.signal
                        )

                    const ruleCounts = new Map<string, number>()
                    for (const rule of rules) {
                        if (!rule.type) continue
                        ruleCounts.set(
                            rule.type,
                            (ruleCounts.get(rule.type) ?? 0) + 1
                        )
                    }

                    // Most severe first; types Zally does not define last
                    const categories = Array.from(
                        ruleCounts,
                        ([name, ruleCount]) => ({
                            name,
                            description: describeRuleType(name),
                            ruleCount,
                        })
                    ).sort(
                        (a, b) => ruleTypeRank(a.name) - ruleTypeRank(b.name)
                    )

                    return {
                        content: [
                            {
                                type: 'text',
                                text: categories
                                    .map(
                                        (category) =>
                                            `Category: ${category.name} (${category.ruleCount} rules)\nDescription: ${category.description}`
                                    )
                                    .join('\n\n'),
                            },
                        ],
                        structuredContent: {
                            count: categories.length,
                            categories,
                        },
                    }
                })
        )
    }

    /**
     * Registers all MCP prompts for API Linter integration.
     */
    private registerPrompts(server: McpServer): void {
        server.registerPrompt(
            'api_design_review',
            {
                title: 'API design review',
                description:
                    'Analyze an API specification and provide design feedback based on best practices',
                argsSchema: z.object({
                    specification: z
                        .string()
                        .describe('API specification in JSON or YAML format'),
                    focusAreas: z
                        .string()
                        .optional()
                        .describe(
                            'Comma-separated list of specific areas to focus on (e.g., "security,naming,consistency")'
                        ),
                }),
            },
            async ({ specification, focusAreas }) => {
                this.logger.info('Handling api_design_review prompt request', {
                    specLength: specification.length,
                    focusAreas,
                })

                return {
                    messages: [
                        {
                            role: 'user',
                            content: {
                                type: 'text',
                                text: buildDesignReviewPrompt(
                                    specification,
                                    focusAreas
                                ),
                            },
                        },
                    ],
                }
            }
        )
    }
}

/** Maps a backend violation to the tool's output shape. */
function toViolation(violation: Violation): z.infer<typeof violationSchema> {
    return {
        title: violation.title,
        description: opt(violation.description),
        violationType: opt(violation.violation_type),
        ruleLink: opt(violation.rule_link),
        paths: opt(violation.paths),
        startLine: opt(violation.startLine),
        endLine: opt(violation.endLine),
    }
}

/**
 * Scores a specification from its violations:
 * 2 = more than 10 MUST, 5 = 1-10 MUST, 7 = no MUST but others, 10 = none.
 */
export function calculateQualityScore(violations: Violation[]): QualityScore {
    const breakdown: SeverityBreakdown = { must: 0, should: 0, may: 0, hint: 0 }

    for (const violation of violations) {
        const severity = violation.violation_type?.toLowerCase() || 'should'
        if (severity.includes('must') || severity === 'error') {
            breakdown.must++
        } else if (severity.includes('should') || severity === 'warning') {
            breakdown.should++
        } else if (severity.includes('may') || severity === 'info') {
            breakdown.may++
        } else {
            breakdown.hint++
        }
    }

    let value: number
    let rating: QualityScore['rating']
    if (breakdown.must > 10) {
        value = 2
        rating = 'Critical'
    } else if (breakdown.must > 0) {
        value = 5
        rating = 'Poor'
    } else if (violations.length > 0) {
        value = 7
        rating = 'Good'
    } else {
        value = 10
        rating = 'Perfect'
    }

    return {
        value,
        rating,
        breakdown,
        totalViolations: violations.length,
        goalAchieved: violations.length === 0,
    }
}

function formatQualityScore(score: QualityScore): string {
    const { breakdown } = score
    return (
        `# API Quality Score based on Maturity Score: ${score.value}/10 (${score.rating})\n\n` +
        `## Violation Breakdown:\n` +
        `- MUST violations: ${breakdown.must}\n` +
        `- SHOULD violations: ${breakdown.should}\n` +
        `- MAY violations: ${breakdown.may}\n` +
        `- HINT violations: ${breakdown.hint}\n\n` +
        `Total violations: ${score.totalViolations}\n\n` +
        `## Scoring Rules:\n` +
        `• Score 2/10: More than 10 MUST violations\n` +
        `• Score 5/10: Between 1-10 MUST violations\n` +
        `• Score 7/10: No MUST violations but has other violations\n` +
        `• Score 10/10: No violations of any kind\n\n` +
        `${score.goalAchieved ? '🎉 GOAL ACHIEVED! Your API has no violations.' : '❌ GOAL NOT YET ACHIEVED'}` +
        `\n\n## How to achieve goal:\n` +
        `Fix all violations to reach a perfect 10/10 score. The goal is to have zero violations of all types:\n` +
        `- MUST = 0\n` +
        `- SHOULD = 0\n` +
        `- MAY = 0\n` +
        `- HINT = 0`
    )
}

/** Builds the api_design_review prompt text with the arguments filled in. */
export function buildDesignReviewPrompt(
    specification: string,
    focusAreas?: string
): string {
    const focus = focusAreas?.trim()
        ? `\nFocus specifically on these areas: ${focusAreas.trim()}\n`
        : ''

    return `You are an API design expert reviewing an OpenAPI/Swagger specification. Your task is to provide constructive feedback on the design to help improve it.

Specification:
${specification}
${focus}
Provide your analysis in this structure:
1. Executive Summary - Brief overview of the API's purpose and design approach
2. Strengths - What aspects of the API design are well done
3. Areas for Improvement - Identify design issues categorized by:
   - Resource Naming & Hierarchy
   - Consistency & Patterns
   - Error Handling
   - Security Considerations
   - Performance Implications
   - Documentation Quality
4. Specific Recommendations - Concrete changes that would improve the API
`
}

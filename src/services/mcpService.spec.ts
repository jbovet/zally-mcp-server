import { createMcpHandler, McpHttpHandler } from '@modelcontextprotocol/server'
import {
    Client,
    StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client'
import {
    McpService,
    SERVER_INFO,
    buildDesignReviewPrompt,
    calculateQualityScore,
} from './mcpService'
import { ApiLinterService } from './apiLinterService'
import { LinterResult, Rule, Violation } from '../models/apiLinter'
import { AppLogger } from '../utils/logger'
import { SpanKind, SpanStatusCode, trace } from '@opentelemetry/api'
import { startTestTracing, TestTracing } from '../testing/tracing'
import { Metrics } from '../utils/metrics'
import {
    ApiLinterServerApiError,
    ApiLinterServerNetworkError,
    InvalidSpecificationError,
} from '../utils/errors'

jest.mock('../utils/metrics', () => ({
    Metrics: {
        recordMcpTool: jest.fn(),
        recordError: jest.fn(),
        recordMcpRequest: jest.fn(),
    },
}))

const violation = (violation_type: string, extra: Partial<Violation> = {}) =>
    ({
        title: `${violation_type} violation`,
        description: 'desc',
        violation_type,
        rule_link: 'https://rules/1',
        paths: ['/pets'],
        ...extra,
    }) as Violation

const linterResult = (violations: Violation[]): LinterResult => ({
    external_id: 'ext-1',
    message: '',
    violations,
    violations_count: new Map(),
})

const rules: Rule[] = [
    {
        title: 'Use kebab-case',
        type: 'MUST',
        url: 'https://rules/129',
        code: '129',
        isActive: true,
    },
    {
        title: 'Prefer plurals',
        type: 'SHOULD',
        url: 'https://rules/134',
        code: '134',
        isActive: true,
    },
    {
        title: 'Another must',
        type: 'MUST',
        url: 'https://rules/150',
        code: '150',
        isActive: false,
    },
]

describe('McpService', () => {
    let linter: jest.Mocked<ApiLinterService>
    let logger: jest.Mocked<AppLogger>
    let service: McpService
    let client: Client
    let handler: McpHttpHandler

    beforeEach(async () => {
        linter = {
            validateSpecification: jest.fn(),
            validateSpecificationIgnoringRules: jest.fn(),
            getLintingRules: jest.fn(),
            getCachedLintingRules: jest.fn(),
            rulesCacheTtlMs: 300_000,
            formatLinterResults: jest.fn().mockReturnValue('formatted'),
        } as unknown as jest.Mocked<ApiLinterService>
        logger = {
            error: jest.fn(),
            warn: jest.fn(),
            info: jest.fn(),
            http: jest.fn(),
            debug: jest.fn(),
        } as unknown as jest.Mocked<AppLogger>

        service = new McpService(linter, logger)

        // Serve the real HTTP handler in-process: the client's fetch calls it
        // directly, so the full 2026-07-28 path runs without opening a port.
        handler = createMcpHandler(() => service.createServer())
        client = new Client(
            { name: 'test-client', version: '1.0.0' },
            { versionNegotiation: { mode: 'auto' } }
        )
        await client.connect(
            new StreamableHTTPClientTransport(new URL('http://mcp.test/mcp'), {
                fetch: (input, init) => handler.fetch(new Request(input, init)),
            })
        )
    })

    afterEach(async () => {
        await client.close()
        await handler.close()
    })

    describe('createServer', () => {
        it('returns a new instance on every call', () => {
            expect(service.createServer()).not.toBe(service.createServer())
        })

        it('negotiates the 2026-07-28 protocol revision', () => {
            expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28')
        })

        it('advertises server info and instructions', () => {
            expect(client.getServerVersion()).toMatchObject(SERVER_INFO)
            expect(client.getInstructions()).toContain(
                'validate_api_specification'
            )
        })

        it('lists four read-only tools with output schemas', async () => {
            const { tools } = await client.listTools()
            expect(tools.map((t) => t.name).sort()).toEqual([
                'calculate_api_quality_score',
                'get_rule_categories',
                'list_rules',
                'validate_api_specification',
            ])
            for (const tool of tools) {
                expect(tool.title).toBeTruthy()
                expect(tool.outputSchema).toBeDefined()
                expect(tool.annotations).toMatchObject({
                    readOnlyHint: true,
                    destructiveHint: false,
                })
            }
        })
    })

    describe('validate_api_specification', () => {
        it('validates with all rules when no ruleIds are given', async () => {
            linter.validateSpecification.mockResolvedValue(
                linterResult([
                    violation('MUST', { rule_link: null as unknown as string }),
                ])
            )

            const result = await client.callTool({
                name: 'validate_api_specification',
                arguments: { spec: 'openapi: 3.0.0' },
            })

            expect(linter.validateSpecification).toHaveBeenCalledWith(
                'openapi: 3.0.0'
            )
            expect(
                linter.validateSpecificationIgnoringRules
            ).not.toHaveBeenCalled()
            expect(result.isError).toBeFalsy()
            expect(result.content).toEqual([
                { type: 'text', text: 'Validation completed. Found 1 issues.' },
                { type: 'text', text: 'formatted' },
            ])
            expect(result.structuredContent).toEqual({
                violationsCount: 1,
                violations: [
                    {
                        title: 'MUST violation',
                        description: 'desc',
                        violationType: 'MUST',
                        paths: ['/pets'],
                    },
                ],
            })
        })

        it('passes ignoreRuleCodes as rules to ignore', async () => {
            linter.validateSpecificationIgnoringRules.mockResolvedValue(
                linterResult([])
            )

            const result = await client.callTool({
                name: 'validate_api_specification',
                arguments: { spec: '{}', ignoreRuleCodes: ['129', '134'] },
            })

            expect(
                linter.validateSpecificationIgnoringRules
            ).toHaveBeenCalledWith('{}', ['129', '134'])
            expect(linter.validateSpecification).not.toHaveBeenCalled()
            expect(logger.warn).not.toHaveBeenCalled()
            expect(result.structuredContent).toEqual({
                violationsCount: 0,
                violations: [],
            })
        })

        it('still accepts the deprecated ruleIds and logs a warning', async () => {
            linter.validateSpecificationIgnoringRules.mockResolvedValue(
                linterResult([])
            )

            await client.callTool({
                name: 'validate_api_specification',
                arguments: { spec: '{}', ruleIds: ['129'] },
            })

            expect(
                linter.validateSpecificationIgnoringRules
            ).toHaveBeenCalledWith('{}', ['129'])
            expect(logger.warn).toHaveBeenCalledWith(
                expect.stringContaining('deprecated ruleIds'),
                { ruleIds: ['129'] }
            )
        })

        it('merges ignoreRuleCodes and ruleIds without duplicates', async () => {
            linter.validateSpecificationIgnoringRules.mockResolvedValue(
                linterResult([])
            )

            await client.callTool({
                name: 'validate_api_specification',
                arguments: {
                    spec: '{}',
                    ignoreRuleCodes: ['129', '134'],
                    ruleIds: ['134', '215'],
                },
            })

            expect(
                linter.validateSpecificationIgnoringRules
            ).toHaveBeenCalledWith('{}', ['129', '134', '215'])
        })

        it('validates with all rules when the ignore lists are empty', async () => {
            linter.validateSpecification.mockResolvedValue(linterResult([]))

            await client.callTool({
                name: 'validate_api_specification',
                arguments: { spec: '{}', ignoreRuleCodes: [], ruleIds: [] },
            })

            expect(linter.validateSpecification).toHaveBeenCalledWith('{}')
            expect(
                linter.validateSpecificationIgnoringRules
            ).not.toHaveBeenCalled()
        })

        it('advertises ignoreRuleCodes and marks ruleIds as deprecated', async () => {
            const { tools } = await client.listTools()
            const tool = tools.find(
                (t) => t.name === 'validate_api_specification'
            )
            const properties = tool?.inputSchema.properties as Record<
                string,
                Record<string, unknown>
            >

            expect(properties.ignoreRuleCodes).toMatchObject({
                type: 'array',
                description: expect.stringContaining('Rule codes to ignore'),
            })
            expect(properties.ruleIds).toMatchObject({
                deprecated: true,
                description: 'Deprecated: use ignoreRuleCodes.',
            })
            expect(tool?.inputSchema.required).toEqual(['spec'])
        })

        it('returns a tool error when the linter fails', async () => {
            linter.validateSpecification.mockRejectedValue(
                new ApiLinterServerNetworkError(
                    'Network error when validating specification: connect ECONNREFUSED 10.0.0.5:8080'
                )
            )

            const result = await client.callTool({
                name: 'validate_api_specification',
                arguments: { spec: '{}' },
            })

            expect(result.isError).toBe(true)
            const [content] = result.content as { text: string }[]
            expect(content.text).toMatch(
                /^validate_api_specification failed: The API linter service is unavailable; try again later \(reference: [0-9a-f-]{36}\)$/
            )
            expect(content.text).not.toContain('10.0.0.5')
            // An outage: counts in the tool error rate
            expect(Metrics.recordMcpTool).toHaveBeenLastCalledWith(
                'validate_api_specification',
                'failure',
                expect.any(Number)
            )

            // The reference ties the client's error to the log entry.
            const reference = content.text.match(/reference: ([0-9a-f-]+)/)![1]
            expect(logger.error).toHaveBeenCalledWith(
                'Error in validate_api_specification',
                expect.objectContaining({
                    requestId: reference,
                    error: expect.stringContaining('10.0.0.5'),
                })
            )
        })

        it('points to the syntax error of a specification Zally cannot parse', async () => {
            linter.validateSpecification.mockRejectedValue(
                new InvalidSpecificationError(
                    'Invalid specification syntax when validating specification',
                    500,
                    2,
                    3
                )
            )

            const result = await client.callTool({
                name: 'validate_api_specification',
                arguments: { spec: 'openapi: [3.0.0' },
            })

            expect(result.isError).toBe(true)
            expect((result.content as { text: string }[])[0].text).toMatch(
                /^validate_api_specification failed: The specification is not valid YAML or JSON \(syntax error at line 2, column 3\); fix it and try again \(reference: [0-9a-f-]{36}\)$/
            )
            // A client mistake, not an incident.
            expect(logger.error).not.toHaveBeenCalled()
            expect(Metrics.recordMcpTool).toHaveBeenLastCalledWith(
                'validate_api_specification',
                'rejected',
                expect.any(Number)
            )
            expect(logger.warn).toHaveBeenCalledWith(
                'validate_api_specification request rejected',
                expect.objectContaining({
                    error: 'Invalid specification syntax when validating specification',
                })
            )
        })

        it('tells the client when the linter rejects the specification', async () => {
            linter.validateSpecification.mockRejectedValue(
                new ApiLinterServerApiError(
                    'Invalid format: Request failed with status code 400',
                    400
                )
            )

            const result = await client.callTool({
                name: 'validate_api_specification',
                arguments: { spec: 'not a spec' },
            })

            expect(result.isError).toBe(true)
            expect((result.content as { text: string }[])[0].text).toContain(
                'The API linter rejected the request'
            )
        })

        it('rejects calls without the required spec argument', async () => {
            const result = await client.callTool({
                name: 'validate_api_specification',
                arguments: {},
            })
            expect(result.isError).toBe(true)
            expect(linter.validateSpecification).not.toHaveBeenCalled()
        })
    })

    describe('resources', () => {
        beforeEach(() => {
            linter.getCachedLintingRules.mockResolvedValue(rules)
        })

        it('lists zally://rules and one resource per rule', async () => {
            const { resources } = await client.listResources()

            expect(resources.map((r) => r.uri)).toEqual([
                'zally://rules',
                'zally://rules/129',
                'zally://rules/134',
                'zally://rules/150',
            ])
            expect(resources[1]).toMatchObject({
                name: 'rule-129',
                title: 'Use kebab-case',
                description: 'MUST rule 129',
                mimeType: 'text/markdown',
            })
        })

        it('advertises the zally://rules/{code} template', async () => {
            const { resourceTemplates } = await client.listResourceTemplates()

            expect(resourceTemplates).toEqual([
                expect.objectContaining({
                    uriTemplate: 'zally://rules/{code}',
                    mimeType: 'text/markdown',
                }),
            ])
        })

        it('reads every rule as JSON from zally://rules', async () => {
            const result = await client.readResource({ uri: 'zally://rules' })

            const [content] = result.contents as { text: string }[]
            expect(content).toMatchObject({
                uri: 'zally://rules',
                mimeType: 'application/json',
            })
            expect(JSON.parse(content.text)).toEqual({
                count: 3,
                rules: [
                    expect.objectContaining({ code: '129', type: 'MUST' }),
                    expect.objectContaining({ code: '134' }),
                    expect.objectContaining({ code: '150', isActive: false }),
                ],
            })
        })

        it('reads one rule as Markdown', async () => {
            const result = await client.readResource({
                uri: 'zally://rules/129',
            })

            expect(result.contents).toEqual([
                {
                    uri: 'zally://rules/129',
                    mimeType: 'text/markdown',
                    text:
                        '# Use kebab-case\n\n- Code: 129\n- Type: MUST\n' +
                        '- Active: yes\n- Guideline: https://rules/129\n',
                },
            ])
        })

        it('answers an unknown rule code with invalid params', async () => {
            await expect(
                client.readResource({ uri: 'zally://rules/999' })
            ).rejects.toMatchObject({
                code: -32602,
                message: expect.stringContaining('Unknown rule code: 999'),
            })
        })

        it('does not leak upstream details when Zally fails', async () => {
            linter.getCachedLintingRules.mockRejectedValue(
                new ApiLinterServerNetworkError(
                    'connect ECONNREFUSED 10.0.0.5:8080'
                )
            )

            const error = await client
                .readResource({ uri: 'zally://rules' })
                .catch((e: unknown) => e as Error)

            expect((error as Error).message).toMatch(
                /Reading rules failed: The API linter service is unavailable; try again later \(reference: [0-9a-f-]{36}\)/
            )
            expect((error as Error).message).not.toContain('10.0.0.5')
            expect(logger.error).toHaveBeenCalledWith(
                'Error in Reading rules',
                expect.objectContaining({
                    error: expect.stringContaining('10.0.0.5'),
                })
            )
        })

        it('still lists zally://rules when Zally fails', async () => {
            linter.getCachedLintingRules.mockRejectedValue(new Error('down'))

            const { resources } = await client.listResources()

            expect(resources.map((r) => r.uri)).toEqual(['zally://rules'])
            expect(logger.warn).toHaveBeenCalledWith(
                'Could not list rule resources',
                { error: 'down' }
            )
        })

        it('completes rule codes', async () => {
            const result = await client.complete({
                ref: { type: 'ref/resource', uri: 'zally://rules/{code}' },
                argument: { name: 'code', value: '1' },
            })

            expect(result.completion.values).toEqual(['129', '134', '150'])
        })
    })

    describe('OpenTelemetry', () => {
        let tracing: TestTracing

        beforeAll(() => {
            tracing = startTestTracing()
        })
        afterAll(() => tracing.stop())
        beforeEach(() => tracing.exporter.reset())

        const mcpSpan = (name: string) =>
            tracing.exporter
                .getFinishedSpans()
                .find((span) => span.name === name)

        it('records a server span per tool call, around the linter call', async () => {
            let activeSpanId: string | undefined
            linter.validateSpecification.mockImplementation(async () => {
                activeSpanId = trace.getActiveSpan()?.spanContext().spanId
                return linterResult([])
            })

            await client.callTool({
                name: 'validate_api_specification',
                arguments: { spec: 'openapi: 3.0.0' },
            })

            const span = mcpSpan('tools/call validate_api_specification')
            expect(span).toMatchObject({
                kind: SpanKind.SERVER,
                attributes: {
                    'mcp.method.name': 'tools/call',
                    'gen_ai.operation.name': 'execute_tool',
                    'gen_ai.tool.name': 'validate_api_specification',
                    'mcp.protocol.version': '2026-07-28',
                },
                status: { code: SpanStatusCode.UNSET },
            })
            expect(activeSpanId).toBe(span?.spanContext().spanId)
        })

        it('marks tool errors on the span', async () => {
            linter.validateSpecification.mockRejectedValue(new Error('down'))

            await client.callTool({
                name: 'validate_api_specification',
                arguments: { spec: 'openapi: 3.0.0' },
            })

            expect(
                mcpSpan('tools/call validate_api_specification')
            ).toMatchObject({
                attributes: { 'error.type': 'tool_error' },
                status: { code: SpanStatusCode.ERROR },
            })
        })

        it('records the resource URI of resource reads', async () => {
            linter.getCachedLintingRules.mockResolvedValue(rules)

            await client.readResource({ uri: 'zally://rules/129' })

            expect(mcpSpan('resources/read')?.attributes).toMatchObject({
                'mcp.resource.uri': 'zally://rules/129',
            })
        })
    })

    describe('list_rules', () => {
        it('returns rules as text and structured content', async () => {
            linter.getCachedLintingRules.mockResolvedValue(rules)

            const result = await client.callTool({
                name: 'list_rules',
                arguments: {},
            })

            expect(result.structuredContent).toEqual({
                count: 3,
                rules: [
                    {
                        code: '129',
                        title: 'Use kebab-case',
                        type: 'MUST',
                        url: 'https://rules/129',
                        isActive: true,
                    },
                    {
                        code: '134',
                        title: 'Prefer plurals',
                        type: 'SHOULD',
                        url: 'https://rules/134',
                        isActive: true,
                    },
                    {
                        code: '150',
                        title: 'Another must',
                        type: 'MUST',
                        url: 'https://rules/150',
                        isActive: false,
                    },
                ],
            })
            const [text] = result.content as Array<{ text: string }>
            expect(text.text).toContain(
                'Rule: Use kebab-case (code: 129) - https://rules/129'
            )
        })

        it('returns a tool error when the linter fails', async () => {
            linter.getCachedLintingRules.mockRejectedValue(new Error('boom'))
            const result = await client.callTool({
                name: 'list_rules',
                arguments: {},
            })
            expect(result.isError).toBe(true)
        })
    })

    describe('calculate_api_quality_score', () => {
        it('returns the score as structured content', async () => {
            linter.validateSpecification.mockResolvedValue(
                linterResult([violation('MUST'), violation('SHOULD')])
            )

            const result = await client.callTool({
                name: 'calculate_api_quality_score',
                arguments: { spec: '{}' },
            })

            expect(result.structuredContent).toEqual({
                value: 5,
                rating: 'Poor',
                breakdown: { must: 1, should: 1, may: 0, hint: 0 },
                totalViolations: 2,
                goalAchieved: false,
            })
            const [text] = result.content as Array<{ text: string }>
            expect(text.text).toContain('5/10 (Poor)')
        })
    })

    describe('calculateQualityScore', () => {
        it.each([
            [[], 10, 'Perfect'],
            [[violation('HINT')], 7, 'Good'],
            [[violation('MAY'), violation('info')], 7, 'Good'],
            [[violation('error')], 5, 'Poor'],
            [Array.from({ length: 10 }, () => violation('MUST')), 5, 'Poor'],
            [
                Array.from({ length: 11 }, () => violation('MUST')),
                2,
                'Critical',
            ],
        ])('scores %# correctly', (violations, value, rating) => {
            const score = calculateQualityScore(violations as Violation[])
            expect(score.value).toBe(value)
            expect(score.rating).toBe(rating)
            expect(score.goalAchieved).toBe(violations.length === 0)
        })

        it('counts severities', () => {
            const score = calculateQualityScore([
                violation('MUST'),
                violation('warning'),
                violation('MAY'),
                violation('HINT'),
                violation(''),
            ])
            // An empty violation_type defaults to SHOULD
            expect(score.breakdown).toEqual({
                must: 1,
                should: 2,
                may: 1,
                hint: 1,
            })
        })
    })

    describe('get_rule_categories', () => {
        it('groups rules by type', async () => {
            linter.getCachedLintingRules.mockResolvedValue(rules)

            const result = await client.callTool({
                name: 'get_rule_categories',
                arguments: {},
            })

            expect(result.structuredContent).toEqual({
                count: 2,
                categories: [
                    {
                        name: 'MUST',
                        description: 'Use kebab-case',
                        ruleCount: 2,
                    },
                    {
                        name: 'SHOULD',
                        description: 'Prefer plurals',
                        ruleCount: 1,
                    },
                ],
            })
        })
    })

    describe('api_design_review prompt', () => {
        it('fills the specification and focus areas into the prompt', async () => {
            const result = await client.getPrompt({
                name: 'api_design_review',
                arguments: {
                    specification: 'openapi: 3.1.0 # MARKER',
                    focusAreas: 'security,naming',
                },
            })

            expect(result.messages).toHaveLength(1)
            const text = (result.messages[0].content as { text: string }).text
            expect(text).toContain('openapi: 3.1.0 # MARKER')
            expect(text).toContain(
                'Focus specifically on these areas: security,naming'
            )
            expect(text).not.toContain('{{')
        })

        it('omits the focus line when no focus areas are given', () => {
            const text = buildDesignReviewPrompt('spec')
            expect(text).toContain('spec')
            expect(text).not.toContain('Focus specifically')
        })
    })
})

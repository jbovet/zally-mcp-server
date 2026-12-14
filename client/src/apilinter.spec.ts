import {
    createMcpHandler,
    McpHttpHandler,
    McpServer,
} from '@modelcontextprotocol/server'
import { z } from 'zod'
import { ApiLinterMcpClient } from '.'

/**
 * Behaviour of the fake API Linter server, changed per test.
 */
interface FakeState {
    lastValidateArgs?: { spec: string; ignoreRuleCodes?: string[] }
    failTools: boolean
    omitStructured: boolean
}

const VIOLATIONS = [
    {
        title: 'Use kebab-case',
        description: 'Path segments must be kebab-case',
        violationType: 'MUST',
        ruleLink: 'https://rules/129',
        paths: ['/petOwners', '/petOwners/{id}'],
        startLine: 4,
        endLine: 9,
    },
    { title: 'Prefer plurals', violationType: 'SHOULD' },
]

/**
 * An in-process MCP server with the same tool contract (names, inputs,
 * structured outputs) as the API Linter MCP server.
 */
function fakeServer(state: FakeState): McpServer {
    const server = new McpServer({ name: 'fake-linter', version: '1.0.0' })

    const result = (text: string, structured: Record<string, unknown>) =>
        state.failTools
            ? {
                  content: [{ type: 'text' as const, text: 'linter is down' }],
                  isError: true,
              }
            : {
                  content: [{ type: 'text' as const, text }],
                  ...(state.omitStructured
                      ? {}
                      : { structuredContent: structured }),
              }

    server.registerTool(
        'validate_api_specification',
        {
            inputSchema: z.object({
                spec: z.string(),
                ignoreRuleCodes: z.array(z.string()).optional(),
            }),
        },
        async (args) => {
            state.lastValidateArgs = args
            return result('Validation completed. Found 2 issues.', {
                violationsCount: VIOLATIONS.length,
                violations: VIOLATIONS,
            })
        }
    )

    server.registerTool('list_rules', {}, async () =>
        result('Found 1 rules.', {
            count: 1,
            rules: [
                {
                    code: '129',
                    title: 'Use kebab-case',
                    type: 'MUST',
                    url: 'https://rules/129',
                    isActive: true,
                },
            ],
        })
    )

    server.registerTool(
        'calculate_api_quality_score',
        { inputSchema: z.object({ spec: z.string() }) },
        async () =>
            result('# API Quality Score 5/10 (Poor)', {
                value: 5,
                rating: 'Poor',
                breakdown: { must: 1, should: 1, may: 0, hint: 0 },
                totalViolations: 2,
                goalAchieved: false,
            })
    )

    server.registerTool('get_rule_categories', {}, async () =>
        result('Category: MUST (1 rules)', {
            count: 1,
            categories: [
                { name: 'MUST', description: 'Use kebab-case', ruleCount: 1 },
            ],
        })
    )

    server.registerPrompt(
        'api_design_review',
        {
            argsSchema: z.object({
                specification: z.string(),
                focusAreas: z.string().optional(),
            }),
        },
        async ({ specification, focusAreas }) => ({
            messages: [
                {
                    role: 'user',
                    content: {
                        type: 'text',
                        text: `Review: ${specification} [${focusAreas ?? 'all'}]`,
                    },
                },
            ],
        })
    )

    return server
}

describe('ApiLinterMcpClient', () => {
    let state: FakeState
    let handler: McpHttpHandler
    let client: ApiLinterMcpClient

    const newClient = (
        fetchImpl: typeof fetch = (input, init) =>
            handler.fetch(new Request(input, init))
    ) => new ApiLinterMcpClient('http://linter.test/mcp', { fetch: fetchImpl })

    beforeEach(() => {
        state = { failTools: false, omitStructured: false }
        handler = createMcpHandler(() => fakeServer(state))
        client = newClient()
    })

    afterEach(async () => {
        await client.disconnect()
        await handler.close()
    })

    describe('connection', () => {
        it('connects using protocol revision 2026-07-28', async () => {
            expect(client.getConnectionStatus()).toBe(false)
            expect(client.getProtocolVersion()).toBeUndefined()

            await client.connect()

            expect(client.getConnectionStatus()).toBe(true)
            expect(client.getProtocolVersion()).toBe('2026-07-28')
        })

        it('reports connection failures', async () => {
            const failing = newClient(async () => {
                throw new Error('ECONNREFUSED')
            })
            const error = await failing.connect().catch((e: Error) => e)
            expect(error).toBeInstanceOf(Error)
            expect((error as Error).message).toMatch(
                /Failed to connect to API Linter MCP server/
            )
            // The original error stays attached, for debugging
            expect((error as Error).cause).toBeInstanceOf(Error)
            expect(failing.getConnectionStatus()).toBe(false)
        })

        it('disconnects', async () => {
            await client.connect()
            await client.disconnect()
            expect(client.getConnectionStatus()).toBe(false)
        })

        it('treats terminateSession as a no-op against a stateless server', async () => {
            await client.connect()
            await expect(client.terminateSession()).resolves.toBeUndefined()
            expect(client.getConnectionStatus()).toBe(true)
        })

        it.each([
            [
                'validateApiSpecification',
                (c: ApiLinterMcpClient) => c.validateApiSpecification('{}'),
            ],
            ['listRules', (c: ApiLinterMcpClient) => c.listRules()],
            [
                'calculateQualityScore',
                (c: ApiLinterMcpClient) => c.calculateQualityScore('{}'),
            ],
            [
                'getRuleCategories',
                (c: ApiLinterMcpClient) => c.getRuleCategories(),
            ],
            [
                'getApiDesignReview',
                (c: ApiLinterMcpClient) => c.getApiDesignReview('{}'),
            ],
        ])('%s requires a connection', async (_, call) => {
            await expect(call(client)).rejects.toThrow(/not connected/)
        })
    })

    describe('with a connected client', () => {
        beforeEach(async () => {
            await client.connect()
        })

        it('validates a specification from structured content', async () => {
            const result =
                await client.validateApiSpecification('openapi: 3.0.0')

            expect(state.lastValidateArgs).toEqual({ spec: 'openapi: 3.0.0' })
            expect(result).toEqual({
                message: 'Validation completed. Found 2 issues.',
                violationCount: 2,
                validationSuccess: false,
                rawContent: 'Validation completed. Found 2 issues.',
                violations: [
                    {
                        index: 1,
                        title: 'Use kebab-case',
                        description: 'Path segments must be kebab-case',
                        type: 'MUST',
                        path: '/petOwners, /petOwners/{id}',
                        paths: ['/petOwners', '/petOwners/{id}'],
                        ruleLink: 'https://rules/129',
                        startLine: 4,
                        endLine: 9,
                    },
                    {
                        index: 2,
                        title: 'Prefer plurals',
                        description: '',
                        type: 'SHOULD',
                        path: '',
                        paths: [],
                        ruleLink: undefined,
                        startLine: undefined,
                        endLine: undefined,
                    },
                ],
            })
        })

        it('sends rule codes to ignore as ignoreRuleCodes', async () => {
            await client.validateApiSpecification('{}', ['129'])
            expect(state.lastValidateArgs).toEqual({
                spec: '{}',
                ignoreRuleCodes: ['129'],
            })
        })

        it('does not send an empty ignore list', async () => {
            await client.validateApiSpecification('{}', [])
            expect(state.lastValidateArgs).toEqual({ spec: '{}' })
        })

        it('lists rules', async () => {
            await expect(client.listRules()).resolves.toEqual([
                {
                    code: '129',
                    title: 'Use kebab-case',
                    type: 'MUST',
                    url: 'https://rules/129',
                    isActive: true,
                },
            ])
        })

        it('calculates the quality score', async () => {
            await expect(client.calculateQualityScore('{}')).resolves.toEqual({
                value: 5,
                rating: 'Poor',
                breakdown: { must: 1, should: 1, may: 0, hint: 0 },
                totalViolations: 2,
                goalAchieved: false,
            })
        })

        it('gets rule categories', async () => {
            await expect(client.getRuleCategories()).resolves.toEqual([
                { name: 'MUST', description: 'Use kebab-case', ruleCount: 1 },
            ])
        })

        it('gets the design review prompt', async () => {
            await expect(
                client.getApiDesignReview('SPEC', 'security')
            ).resolves.toEqual({
                messages: [
                    { role: 'user', content: 'Review: SPEC [security]' },
                ],
            })
        })

        it('turns tool errors into exceptions', async () => {
            state.failTools = true
            await expect(client.validateApiSpecification('{}')).rejects.toThrow(
                'Error validating API specification: linter is down'
            )
            await expect(client.listRules()).rejects.toThrow(
                'Error listing API linting rules: linter is down'
            )
        })

        it('rejects results without structured content', async () => {
            state.omitStructured = true
            await expect(client.listRules()).rejects.toThrow(
                /no structured content/
            )
        })

        it('rejects unknown prompts with a clear message', async () => {
            await handler.close()
            handler = createMcpHandler(() => {
                const server = new McpServer({ name: 'empty', version: '1' })
                server.registerTool('noop', {}, async () => ({ content: [] }))
                return server
            })
            const other = newClient()
            await other.connect()
            await expect(other.getApiDesignReview('{}')).rejects.toThrow(
                /Error getting API design review/
            )
            await expect(other.getApiDesignReview('{}')).rejects.toMatchObject({
                cause: expect.any(Error),
            })
            await other.disconnect()
        })
    })
})

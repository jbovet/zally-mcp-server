import { Tool } from '@modelcontextprotocol/server'
import { collectMcpSurface, McpSurface, renderMcpReference } from './mcpReference'

const surface = (overrides: Partial<McpSurface> = {}): McpSurface => ({
    serverInfo: { name: 'server', version: '1.2.3' },
    supportedVersions: ['2026-07-28'],
    capabilities: { tools: {} },
    tools: [],
    resources: [],
    resourceTemplates: [],
    prompts: [],
    ...overrides,
})

const tool = (overrides: Partial<Tool>): Tool => ({
    name: 'tool',
    inputSchema: { type: 'object' },
    ...overrides,
})

describe('collectMcpSurface', () => {
    it('lists what the server offers, through the protocol', async () => {
        const result = await collectMcpSurface()

        expect(result.serverInfo?.name).toBe('ApiLinterServer-Integration')
        expect(result.supportedVersions).toContain('2026-07-28')
        expect(result.tools.map((t) => t.name).sort()).toEqual([
            'calculate_api_quality_score',
            'get_rule_categories',
            'list_rules',
            'validate_api_specification',
        ])
        expect(result.resources.map((r) => r.uri)).toEqual(['zally://rules'])
        expect(result.resourceTemplates.map((t) => t.uriTemplate)).toEqual([
            'zally://rules/{code}',
        ])
        expect(result.prompts.map((p) => p.name)).toEqual([
            'api_design_review',
        ])
    })
})

describe('renderMcpReference', () => {
    it('says "None." for empty sections', () => {
        const md = renderMcpReference(
            surface({ tools: [tool({ name: 'bare' })] })
        )

        expect(md).toContain('## Resources\n\nNone.')
        expect(md).toContain('### Resource templates\n\nNone.')
        expect(md).toContain('## Prompts\n\nNone.')
        expect(md).toContain('**Arguments**\n\nNone.')
        expect(md).toContain('**Result** (`structuredContent`)\n\nText content only.')
        expect(md.endsWith('\n')).toBe(true)
    })

    it('flattens nested properties and names their types', () => {
        const md = renderMcpReference(
            surface({
                tools: [
                    tool({
                        inputSchema: {
                            type: 'object',
                            properties: {
                                mode: { enum: ['a', 'b'] },
                                fixed: { const: 1 },
                                either: {
                                    anyOf: [
                                        { type: 'string' },
                                        { type: 'number' },
                                    ],
                                },
                                nullable: { type: ['string', 'null'] },
                                anything: {},
                                list: { type: 'array' },
                                items: {
                                    type: 'array',
                                    items: {
                                        type: 'object',
                                        properties: { id: { type: 'string' } },
                                        required: ['id'],
                                    },
                                },
                                nested: {
                                    type: 'object',
                                    properties: { deep: { type: 'integer' } },
                                },
                            },
                            required: ['mode'],
                        },
                    }),
                ],
            })
        )

        expect(md).toContain('| `mode` | `"a" \\| "b"` | yes |')
        expect(md).toContain('| `fixed` | `1` | no |')
        expect(md).toContain('| `either` | `string \\| number` | no |')
        expect(md).toContain('| `nullable` | `string \\| null` | no |')
        expect(md).toContain('| `anything` | `any` | no |')
        expect(md).toContain('| `list` | `array` | no |')
        expect(md).toContain('| `items` | `object[]` | no |')
        expect(md).toContain('| `items[].id` | `string` | yes |')
        expect(md).toContain('| `nested.deep` | `integer` | no |')
    })

    it('notes deprecation and defaults, and escapes table cells', () => {
        const md = renderMcpReference(
            surface({
                tools: [
                    tool({
                        description: 'Does a | b\nand more',
                        inputSchema: {
                            type: 'object',
                            properties: {
                                old: { type: 'string', deprecated: true },
                                older: {
                                    type: 'string',
                                    deprecated: true,
                                    description: 'Deprecated: use new.',
                                },
                                size: { type: 'integer', default: 10 },
                            },
                        },
                    }),
                ],
            })
        )

        expect(md).toContain('| `old` | `string` | no | **Deprecated.** |')
        expect(md).toContain('| `older` | `string` | no | Deprecated: use new. |')
        expect(md).toContain('| `size` | `integer` | no | Default: `10`. |')
        expect(md).toContain('| [`tool`](#tool) | Does a \\| b and more |')
    })

    it('lists annotations', () => {
        const render = (annotations: Tool['annotations']) =>
            renderMcpReference(surface({ tools: [tool({ annotations })] }))

        expect(
            render({
                readOnlyHint: false,
                destructiveHint: true,
                openWorldHint: true,
            })
        ).toContain('Annotations: writes, destructive, open world.')
        expect(render({})).not.toContain('Annotations')
        expect(render(undefined)).not.toContain('Annotations')
    })

    it('renders the server, resources and prompts', () => {
        const md = renderMcpReference(
            surface({
                serverInfo: undefined,
                instructions: 'Use it\nwell',
                resources: [{ uri: 'x://a', name: 'a' }],
                resourceTemplates: [
                    {
                        uriTemplate: 'x://a/{id}',
                        name: 'one',
                        title: 'One',
                        mimeType: 'text/plain',
                    },
                ],
                prompts: [
                    { name: 'bare' },
                    {
                        name: 'review',
                        title: 'Review',
                        arguments: [{ name: 'spec', required: true }],
                    },
                ],
            })
        )

        expect(md).not.toContain('| Server |')
        expect(md).toContain('> Use it well')
        expect(md).toContain('| `x://a` | a |  |  |')
        expect(md).toContain('| `x://a/{id}` | One | `text/plain` |  |')
        expect(md).toContain('### `bare`\n\n**Arguments**\n\nNone.')
        expect(md).toContain('**Review.**')
        expect(md).toContain('| `spec` | yes |  |')
    })
})

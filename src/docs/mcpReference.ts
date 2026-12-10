import {
    CLIENT_CAPABILITIES_META_KEY,
    CLIENT_INFO_META_KEY,
    createMcpHandler,
    DiscoverResult,
    Implementation,
    Prompt,
    PROTOCOL_VERSION_META_KEY,
    Resource,
    ResourceTemplateType,
    SERVER_INFO_META_KEY,
    Tool,
} from '@modelcontextprotocol/server'
import { McpService } from '../services/mcpService'
import { ApiLinterService } from '../services/apiLinterService'
import { AppLogger } from '../utils/logger'
import { MCP_PROTOCOL_VERSION } from './openapi'
import { VERSION } from '../version'

/** What an MCP client sees of the server. */
export interface McpSurface {
    serverInfo?: Implementation
    supportedVersions: string[]
    capabilities: DiscoverResult['capabilities']
    instructions?: string
    tools: Tool[]
    resources: Resource[]
    resourceTemplates: ResourceTemplateType[]
    prompts: Prompt[]
}

/** The part of JSON Schema that tool schemas use. */
interface JsonSchema {
    type?: string | string[]
    description?: string
    deprecated?: boolean
    enum?: unknown[]
    const?: unknown
    items?: JsonSchema
    properties?: Record<string, JsonSchema>
    required?: string[]
    anyOf?: JsonSchema[]
    oneOf?: JsonSchema[]
    default?: unknown
}

const silentLogger = {
    error: () => {},
    warn: () => {},
    info: () => {},
    http: () => {},
    debug: () => {},
} as unknown as AppLogger

/**
 * Lists the server's tools, resources and prompts the way a client would:
 * through the MCP protocol, against a server whose linter is never called.
 */
export async function collectMcpSurface(): Promise<McpSurface> {
    const linter = {
        getCachedLintingRules: async () => [],
        rulesCacheTtlMs: 0,
    } as unknown as ApiLinterService
    const service = new McpService(linter, silentLogger)
    const handler = createMcpHandler(() => service.createServer())

    let id = 0
    const call = async <T>(
        method: string,
        params: Record<string, unknown> = {}
    ): Promise<T> => {
        const response = await handler.fetch(
            new Request('http://localhost/mcp', {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    accept: 'application/json, text/event-stream',
                    'mcp-protocol-version': MCP_PROTOCOL_VERSION,
                    'mcp-method': method,
                },
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: ++id,
                    method,
                    params: {
                        ...params,
                        _meta: {
                            [PROTOCOL_VERSION_META_KEY]:
                                MCP_PROTOCOL_VERSION,
                            [CLIENT_INFO_META_KEY]: {
                                name: 'docs',
                                version: VERSION,
                            },
                            [CLIENT_CAPABILITIES_META_KEY]: {},
                        },
                    },
                }),
            })
        )
        const body = await response.json()
        if (body.error) {
            throw new Error(`${method} failed: ${body.error.message}`)
        }
        return body.result as T
    }

    /** Follows `nextCursor` until the list is complete. */
    const list = async <T>(method: string, key: string): Promise<T[]> => {
        const items: T[] = []
        let cursor: string | undefined
        do {
            const page = await call<Record<string, unknown>>(
                method,
                cursor ? { cursor } : {}
            )
            items.push(...((page[key] as T[]) ?? []))
            cursor = page.nextCursor as string | undefined
        } while (cursor)
        return items
    }

    try {
        const discover = await call<DiscoverResult>('server/discover')
        return {
            serverInfo: discover._meta?.[SERVER_INFO_META_KEY] as
                | Implementation
                | undefined,
            supportedVersions: discover.supportedVersions,
            capabilities: discover.capabilities,
            instructions: discover.instructions,
            tools: await list<Tool>('tools/list', 'tools'),
            resources: await list<Resource>('resources/list', 'resources'),
            resourceTemplates: await list<ResourceTemplateType>(
                'resources/templates/list',
                'resourceTemplates'
            ),
            prompts: await list<Prompt>('prompts/list', 'prompts'),
        }
    } finally {
        await handler.close()
    }
}

/** Text for a Markdown table cell. */
const cell = (text: string | undefined) =>
    (text ?? '').replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ').trim()

const code = (text: string) => `\`${text}\``

/** A short type name for a schema, such as `string[]` or `"a" \| "b"`. */
function typeName(schema: JsonSchema): string {
    if (schema.const !== undefined) return JSON.stringify(schema.const)
    if (schema.enum) return schema.enum.map((v) => JSON.stringify(v)).join(' | ')
    const variants = schema.anyOf ?? schema.oneOf
    if (variants) return variants.map(typeName).join(' | ')
    if (schema.type === 'array') {
        return schema.items ? `${typeName(schema.items)}[]` : 'array'
    }
    if (Array.isArray(schema.type)) return schema.type.join(' | ')
    return schema.type ?? 'any'
}

/** The innermost object schema of a schema, through arrays. */
function objectOf(schema: JsonSchema): JsonSchema | undefined {
    if (schema.properties) return schema
    if (schema.type === 'array' && schema.items) return objectOf(schema.items)
    return undefined
}

/**
 * One row per property, nested properties as `parent.child` (and
 * `parent[].child` through arrays).
 */
function propertyRows(schema: JsonSchema, prefix = ''): string[] {
    const required = new Set(schema.required ?? [])
    return Object.entries(schema.properties ?? {}).flatMap(([name, prop]) => {
        const path = `${prefix}${name}`
        const description = [
            prop.deprecated && !/^deprecated/i.test(prop.description ?? '')
                ? '**Deprecated.**'
                : '',
            prop.description ?? '',
            prop.default !== undefined
                ? `Default: ${code(JSON.stringify(prop.default))}.`
                : '',
        ]
            .filter(Boolean)
            .join(' ')
        const row = `| ${code(path)} | ${cell(code(typeName(prop)))} | ${required.has(name) ? 'yes' : 'no'} | ${cell(description)} |`
        const nested = objectOf(prop)
        const suffix = prop.type === 'array' ? '[].' : '.'
        return nested ? [row, ...propertyRows(nested, path + suffix)] : [row]
    })
}

function propertyTable(schema: JsonSchema | undefined, empty: string): string {
    const rows = schema ? propertyRows(schema) : []
    if (rows.length === 0) return empty
    return [
        '| Name | Type | Required | Description |',
        '| --- | --- | --- | --- |',
        ...rows,
    ].join('\n')
}

function annotationList(tool: Tool): string {
    const a = tool.annotations
    if (!a) return ''
    const hints = [
        a.readOnlyHint ? 'read-only' : a.readOnlyHint === false ? 'writes' : '',
        a.destructiveHint === false ? 'not destructive' : a.destructiveHint ? 'destructive' : '',
        a.idempotentHint ? 'idempotent' : '',
        a.openWorldHint === false ? 'closed world' : a.openWorldHint ? 'open world' : '',
    ].filter(Boolean)
    return hints.length ? `Annotations: ${hints.join(', ')}.` : ''
}

function renderTool(tool: Tool): string {
    return [
        `### ${code(tool.name)}`,
        [tool.title ? `**${tool.title}.**` : '', tool.description ?? '']
            .filter(Boolean)
            .join(' '),
        annotationList(tool),
        '**Arguments**',
        propertyTable(tool.inputSchema as JsonSchema, 'None.'),
        '**Result** (`structuredContent`)',
        propertyTable(
            tool.outputSchema as JsonSchema | undefined,
            'Text content only.'
        ),
    ]
        .filter(Boolean)
        .join('\n\n')
}

function renderPrompt(prompt: Prompt): string {
    const args = prompt.arguments ?? []
    return [
        `### ${code(prompt.name)}`,
        [prompt.title ? `**${prompt.title}.**` : '', prompt.description ?? '']
            .filter(Boolean)
            .join(' '),
        '**Arguments**',
        args.length
            ? [
                  '| Name | Required | Description |',
                  '| --- | --- | --- |',
                  ...args.map(
                      (arg) =>
                          `| ${code(arg.name)} | ${arg.required ? 'yes' : 'no'} | ${cell(arg.description)} |`
                  ),
              ].join('\n')
            : 'None.',
    ]
        .filter(Boolean)
        .join('\n\n')
}

/** Renders the MCP reference as Markdown. */
export function renderMcpReference(surface: McpSurface): string {
    const info = surface.serverInfo
    const capabilities = Object.keys(surface.capabilities ?? {}).sort()
    const sections = [
        '<!-- Generated by `npm run docs` from the server definitions. Do not edit by hand. -->',
        '# MCP reference',
        'What an MCP client sees when it connects to `POST /mcp` (or to the ' +
            'stdio server). The HTTP endpoints are described in ' +
            '[openapi.json](openapi.json).',
        [
            '| | |',
            '| --- | --- |',
            info
                ? `| Server | ${info.title ? `${cell(info.title)}: ` : ''}${code(info.name)} ${info.version} |`
                : '',
            `| Protocol | ${surface.supportedVersions.map(code).join(', ')}; older clients through \`initialize\` |`,
            `| Capabilities | ${capabilities.map(code).join(', ')} |`,
        ]
            .filter(Boolean)
            .join('\n'),
        surface.instructions ? `> ${cell(surface.instructions)}` : '',
        '## Tools',
        [
            '| Tool | Description |',
            '| --- | --- |',
            ...surface.tools.map(
                (tool) =>
                    `| [${code(tool.name)}](#${tool.name}) | ${cell(tool.description)} |`
            ),
        ].join('\n'),
        ...surface.tools.map(renderTool),
        '## Resources',
        surface.resources.length
            ? [
                  '| URI | Name | MIME type | Description |',
                  '| --- | --- | --- | --- |',
                  ...surface.resources.map(
                      (r) =>
                          `| ${code(r.uri)} | ${cell(r.title ?? r.name)} | ${r.mimeType ? code(r.mimeType) : ''} | ${cell(r.description)} |`
                  ),
              ].join('\n')
            : 'None.',
        '### Resource templates',
        surface.resourceTemplates.length
            ? [
                  '| URI template | Name | MIME type | Description |',
                  '| --- | --- | --- | --- |',
                  ...surface.resourceTemplates.map(
                      (t) =>
                          `| ${code(t.uriTemplate)} | ${cell(t.title ?? t.name)} | ${t.mimeType ? code(t.mimeType) : ''} | ${cell(t.description)} |`
                  ),
              ].join('\n')
            : 'None.',
        '## Prompts',
        ...(surface.prompts.length ? surface.prompts.map(renderPrompt) : ['None.']),
    ]
    return sections.filter(Boolean).join('\n\n') + '\n'
}

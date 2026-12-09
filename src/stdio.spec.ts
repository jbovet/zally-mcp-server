import { spawn } from 'child_process'
import { once } from 'events'
import { createServer, Server } from 'http'
import { AddressInfo } from 'net'
import path from 'path'
import { Client } from '@modelcontextprotocol/client'
import {
    getDefaultEnvironment,
    StdioClientTransport,
} from '@modelcontextprotocol/client/stdio'

// Runs src/stdio.ts as a real subprocess (through ts-node, so no build is
// needed) against a fake Zally.
jest.setTimeout(30_000)

const ENTRY = path.join(__dirname, 'stdio.ts')
const ARGS = ['-r', 'ts-node/register', ENTRY]

/** Minimal Zally: two rules and one violation. */
const startFakeZally = async () => {
    const server = createServer((req, res) => {
        res.setHeader('content-type', 'application/json')
        if (req.url?.startsWith('/supported-rules')) {
            res.end(
                JSON.stringify({
                    rules: [
                        {
                            code: '129',
                            title: 'Kebab-case',
                            type: 'MUST',
                            url: 'https://z/129',
                            is_active: true,
                        },
                        {
                            code: '134',
                            title: 'Plurals',
                            type: 'SHOULD',
                            url: 'https://z/134',
                            is_active: true,
                        },
                    ],
                })
            )
            return
        }
        if (req.url === '/api-violations') {
            res.end(
                JSON.stringify({
                    violations: [
                        {
                            title: 'Kebab-case',
                            description: 'd',
                            violation_type: 'MUST',
                            rule_link: 'https://z/129',
                            paths: ['/a'],
                        },
                    ],
                })
            )
            return
        }
        res.statusCode = 404
        res.end('{}')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    return server
}

describe('stdio entry point', () => {
    let zally: Server
    let env: Record<string, string>

    beforeAll(async () => {
        zally = await startFakeZally()
        const { port } = zally.address() as AddressInfo
        env = {
            ...getDefaultEnvironment(),
            APILINTER_URL: `http://127.0.0.1:${port}`,
            APILINTER_MAX_RETRIES: '0',
            LOG_LEVEL: 'debug',
            TS_NODE_TRANSPILE_ONLY: 'true',
        }
    })

    afterAll(async () => {
        zally.closeAllConnections()
        await new Promise((resolve) => zally.close(resolve))
    })

    it.each([
        ['2026-07-28', { versionNegotiation: { mode: 'auto' as const } }],
        ['2025-11-25', {}],
    ])(
        'serves tools and resources to a %s client',
        async (version, options) => {
            const client = new Client(
                { name: 'stdio-test', version: '1' },
                options
            )
            const transport = new StdioClientTransport({
                command: process.execPath,
                args: ARGS,
                env,
                stderr: 'pipe',
            })
            await client.connect(transport)

            try {
                expect(client.getNegotiatedProtocolVersion()).toBe(version)

                const { tools } = await client.listTools()
                expect(tools).toHaveLength(4)

                const validation = await client.callTool({
                    name: 'validate_api_specification',
                    arguments: { spec: 'openapi: 3.0.0' },
                })
                expect(validation.structuredContent).toMatchObject({
                    violationsCount: 1,
                })

                const rule = await client.readResource({
                    uri: 'zally://rules/134',
                })
                expect((rule.contents[0] as { text: string }).text).toContain(
                    '# Plurals'
                )
            } finally {
                await client.close()
            }
        }
    )

    it('writes only JSON-RPC to stdout, logs to stderr, and exits when stdin closes', async () => {
        const child = spawn(process.execPath, ARGS, { env })
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (chunk) => (stdout += chunk))
        child.stderr.on('data', (chunk) => (stderr += chunk))

        child.stdin.write(
            JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'initialize',
                params: {
                    protocolVersion: '2025-06-18',
                    capabilities: {},
                    clientInfo: { name: 'raw', version: '1' },
                },
            }) + '\n'
        )
        while (!stdout.includes('\n')) {
            await once(child.stdout, 'data')
        }
        child.stdin.end()
        const [code] = await once(child, 'exit')

        const lines = stdout.trim().split('\n')
        expect(lines).toHaveLength(1)
        expect(JSON.parse(lines[0])).toMatchObject({
            jsonrpc: '2.0',
            id: 1,
            result: { serverInfo: { name: 'ApiLinterServer-Integration' } },
        })
        expect(stderr).toContain('API Linter MCP server running on stdio')
        expect(stderr).toContain('Shutting down: stdin closed')
        expect(code).toBe(0)
    })
})

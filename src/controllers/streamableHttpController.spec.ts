import express from 'express'
import { AddressInfo } from 'net'
import { Server } from 'http'
import request from 'supertest'
import { McpServer } from '@modelcontextprotocol/server'
import {
    Client,
    StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client'
import { z } from 'zod'
import { StreamableHttpController } from './streamableHttpController'
import { AppLogger } from '../utils/logger'
import { Metrics } from '../utils/metrics'

jest.mock('../utils/metrics', () => ({
    Metrics: {
        recordMcpTool: jest.fn(),
        recordError: jest.fn(),
        recordMcpRequest: jest.fn(),
    },
}))

const ALLOWED_ORIGIN = 'https://allowed.example.com'
const ACCEPT = 'application/json, text/event-stream'

/** A tiny MCP server: `sleep` waits `ms` and echoes `tag`. */
const serverFactory = () => {
    const server = new McpServer({ name: 'test-server', version: '1.0.0' })
    server.registerTool(
        'sleep',
        {
            description: 'Waits and echoes',
            inputSchema: z.object({ tag: z.string(), ms: z.number() }),
        },
        async ({ tag, ms }) => {
            await new Promise((resolve) => setTimeout(resolve, ms))
            return { content: [{ type: 'text', text: `done-${tag}` }] }
        }
    )
    return server
}

const legacyCall = (id: number, method: string, params: object = {}) => ({
    jsonrpc: '2.0',
    id,
    method,
    params,
})

describe('StreamableHttpController', () => {
    let logger: jest.Mocked<AppLogger>
    let controller: StreamableHttpController
    let app: express.Express
    let httpServer: Server
    let baseUrl: string

    beforeEach(async () => {
        jest.clearAllMocks()
        logger = {
            error: jest.fn(),
            warn: jest.fn(),
            info: jest.fn(),
            http: jest.fn(),
            debug: jest.fn(),
        } as unknown as jest.Mocked<AppLogger>

        app = express()
        controller = new StreamableHttpController(app, serverFactory, logger, [
            ALLOWED_ORIGIN,
        ])
        httpServer = app.listen(0)
        await new Promise((resolve) => httpServer.once('listening', resolve))
        const { port } = httpServer.address() as AddressInfo
        baseUrl = `http://127.0.0.1:${port}/mcp`
    })

    afterEach(async () => {
        await controller.close()
        await new Promise((resolve) => httpServer.close(resolve))
    })

    describe('with an SDK v2 client (2026-07-28)', () => {
        it('lists and calls tools', async () => {
            const client = new Client(
                { name: 'c', version: '1' },
                { versionNegotiation: { mode: 'auto' } }
            )
            await client.connect(
                new StreamableHTTPClientTransport(new URL(baseUrl))
            )

            expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28')

            const { tools } = await client.listTools()
            expect(tools.map((t) => t.name)).toEqual(['sleep'])

            const result = await client.callTool({
                name: 'sleep',
                arguments: { tag: 'v2', ms: 1 },
            })
            expect(result.content).toEqual([{ type: 'text', text: 'done-v2' }])
            await client.close()

            expect(Metrics.recordMcpRequest).toHaveBeenCalledWith(
                'streamable-http',
                'success'
            )
        })
    })

    describe('with a 2025-era client (stateless fallback)', () => {
        it('answers initialize and tools/call', async () => {
            const init = await request(app)
                .post('/mcp')
                .set('Accept', ACCEPT)
                .send(
                    legacyCall(1, 'initialize', {
                        protocolVersion: '2025-06-18',
                        capabilities: {},
                        clientInfo: { name: 'old', version: '1' },
                    })
                )
            expect(init.status).toBe(200)
            expect(init.text).toContain('"protocolVersion":"2025-06-18"')

            const call = await request(app)
                .post('/mcp')
                .set('Accept', ACCEPT)
                .set('MCP-Protocol-Version', '2025-06-18')
                .send(
                    legacyCall(2, 'tools/call', {
                        name: 'sleep',
                        arguments: { tag: 'legacy', ms: 1 },
                    })
                )
            expect(call.status).toBe(200)
            expect(call.text).toContain('done-legacy')
        })

        it.each(['get', 'delete'] as const)(
            'answers %s with 405 (no sessions)',
            async (method) => {
                const res = await request(app)
                    [method]('/mcp')
                    .set('Accept', ACCEPT)
                    .set('MCP-Protocol-Version', '2025-06-18')
                expect(res.status).toBe(405)
                expect(Metrics.recordMcpRequest).toHaveBeenCalledWith(
                    'streamable-http',
                    'error'
                )
            }
        )
    })

    it('serves concurrent requests independently', async () => {
        const call = (tag: string, ms: number) =>
            request(app)
                .post('/mcp')
                .set('Accept', ACCEPT)
                .set('MCP-Protocol-Version', '2025-06-18')
                .send(
                    legacyCall(1, 'tools/call', {
                        name: 'sleep',
                        arguments: { tag, ms },
                    })
                )

        const [a, b, c] = await Promise.all([
            call('A', 150),
            call('B', 10),
            call('C', 75),
        ])
        expect([a.status, b.status, c.status]).toEqual([200, 200, 200])
        expect(a.text).toContain('done-A')
        expect(b.text).toContain('done-B')
        expect(c.text).toContain('done-C')
    })

    describe('Origin validation', () => {
        it('rejects origins that are not allowed', async () => {
            const res = await request(app)
                .post('/mcp')
                .set('Origin', 'https://evil.example.com')
                .set('Accept', ACCEPT)
                .send(legacyCall(1, 'tools/list'))

            expect(res.status).toBe(403)
            expect(res.body.error.message).toBe('Forbidden: Invalid origin')
            expect(Metrics.recordError).toHaveBeenCalledWith('client')
        })

        it('accepts configured origins', async () => {
            const res = await request(app)
                .post('/mcp')
                .set('Origin', ALLOWED_ORIGIN)
                .set('Accept', ACCEPT)
                .set('MCP-Protocol-Version', '2025-06-18')
                .send(legacyCall(1, 'tools/list'))

            expect(res.status).toBe(200)
            expect(res.text).toContain('sleep')
        })

        it('accepts requests without an Origin header', async () => {
            const res = await request(app)
                .post('/mcp')
                .set('Accept', ACCEPT)
                .set('MCP-Protocol-Version', '2025-06-18')
                .send(legacyCall(1, 'tools/list'))

            expect(res.status).toBe(200)
        })
    })
})

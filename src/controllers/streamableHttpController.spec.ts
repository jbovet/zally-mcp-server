import express, { RequestHandler } from 'express'
import { AddressInfo } from 'net'
import { Server } from 'http'
import request from 'supertest'
import { closeLocalServers, serveLocal } from '../testing/serveLocal'
import { McpServer } from '@modelcontextprotocol/server'
import {
    Client,
    StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client'
import { z } from 'zod'
import {
    StreamableHttpController,
    StreamableHttpControllerOptions,
} from './streamableHttpController'
import { AppLogger } from '../utils/logger'
import { Metrics } from '../utils/metrics'

jest.mock('../utils/metrics', () => ({
    Metrics: {
        recordMcpTool: jest.fn(),
        recordError: jest.fn(),
        recordMcpRequest: jest.fn(),
        recordRejectedRequest: jest.fn(),
        startMcpRequest: jest.fn(),
    },
}))

const ALLOWED_ORIGIN = 'https://allowed.example.com'
const LOCALHOST = ['localhost', '127.0.0.1', '[::1]']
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
    afterEach(closeLocalServers)

    let logger: jest.Mocked<AppLogger>
    let controller: StreamableHttpController
    let app: express.Express
    let httpServer: Server
    let baseUrl: string
    let origin: string

    /** The functions that ended each request, in order. */
    let endRequest: jest.Mock[]

    beforeEach(async () => {
        jest.clearAllMocks()
        endRequest = []
        jest.mocked(Metrics.startMcpRequest).mockImplementation(() => {
            const end = jest.fn()
            endRequest.push(end)
            return end
        })
        logger = {
            error: jest.fn(),
            warn: jest.fn(),
            info: jest.fn(),
            http: jest.fn(),
            debug: jest.fn(),
        } as unknown as jest.Mocked<AppLogger>

        app = express()
        controller = new StreamableHttpController(app, serverFactory, logger, {
            allowedOrigins: [ALLOWED_ORIGIN],
            allowedHosts: LOCALHOST,
        })
        httpServer = app.listen(0, '127.0.0.1')
        await new Promise((resolve) => httpServer.once('listening', resolve))
        const { port } = httpServer.address() as AddressInfo
        origin = `http://127.0.0.1:${port}`
        baseUrl = `${origin}/mcp`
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
            const init = await request(origin)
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

            const call = await request(origin)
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
                const res = await request(origin)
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

    it('counts every request in flight, rejected ones included', async () => {
        await request(origin)
            .post('/mcp')
            .set('Accept', ACCEPT)
            .set('MCP-Protocol-Version', '2025-06-18')
            .send(legacyCall(1, 'tools/list'))
        await request(origin)
            .post('/mcp')
            .set('Origin', 'https://evil.example.com')
            .send(legacyCall(2, 'tools/list'))

        expect(Metrics.startMcpRequest).toHaveBeenCalledTimes(2)
        expect(Metrics.startMcpRequest).toHaveBeenCalledWith('POST')
        // Ended on 'finish' and on 'close'; Metrics counts the first only
        for (const end of endRequest) {
            expect(end).toHaveBeenCalled()
        }
    })

    it('serves concurrent requests independently', async () => {
        const call = (tag: string, ms: number) =>
            request(origin)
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
            const res = await request(origin)
                .post('/mcp')
                .set('Origin', 'https://evil.example.com')
                .set('Accept', ACCEPT)
                .send(legacyCall(1, 'tools/list'))

            expect(res.status).toBe(403)
            expect(res.body.error.message).toBe('Forbidden: Invalid origin')
            expect(Metrics.recordRejectedRequest).toHaveBeenCalledWith(
                'invalid_origin'
            )
            expect(Metrics.recordError).toHaveBeenCalledWith('client')
            expect(Metrics.recordMcpRequest).toHaveBeenCalledWith(
                'streamable-http',
                'error'
            )
        })

        it('accepts configured origins', async () => {
            const res = await request(origin)
                .post('/mcp')
                .set('Origin', ALLOWED_ORIGIN)
                .set('Accept', ACCEPT)
                .set('MCP-Protocol-Version', '2025-06-18')
                .send(legacyCall(1, 'tools/list'))

            expect(res.status).toBe(200)
            expect(res.text).toContain('sleep')
        })

        it('accepts requests without an Origin header', async () => {
            const res = await request(origin)
                .post('/mcp')
                .set('Accept', ACCEPT)
                .set('MCP-Protocol-Version', '2025-06-18')
                .send(legacyCall(1, 'tools/list'))

            expect(res.status).toBe(200)
        })
    })

    describe('with custom options', () => {
        let extra:
            | { controller: StreamableHttpController; app: express.Express }
            | undefined

        const build = async (
            options: Partial<StreamableHttpControllerOptions>
        ) => {
            const customApp = express()
            extra = {
                app: customApp,
                controller: new StreamableHttpController(
                    customApp,
                    serverFactory,
                    logger,
                    { allowedOrigins: [ALLOWED_ORIGIN], ...options }
                ),
            }
            return serveLocal(customApp)
        }

        const listTools = (url: string) =>
            request(url)
                .post('/mcp')
                .set('Accept', ACCEPT)
                .set('MCP-Protocol-Version', '2025-06-18')

        afterEach(async () => {
            await extra?.controller.close()
            extra = undefined
        })

        describe('Host validation', () => {
            it('rejects hosts that are not allowed', async () => {
                const res = await request(origin)
                    .post('/mcp')
                    .set('Host', 'evil.example.com')
                    .set('Accept', ACCEPT)
                    .send(legacyCall(1, 'tools/list'))

                expect(res.status).toBe(403)
                expect(res.body.error.message).toBe(
                    'Forbidden: Invalid Host header'
                )
                expect(Metrics.recordRejectedRequest).toHaveBeenCalledWith(
                    'invalid_host'
                )
                expect(logger.warn).toHaveBeenCalledWith(
                    'Host validation failed',
                    expect.objectContaining({ host: 'evil.example.com' })
                )
            })

            it('accepts allowed hosts on any port', async () => {
                const res = await listTools(origin)
                    .set('Host', 'localhost:9999')
                    .send(legacyCall(1, 'tools/list'))

                expect(res.status).toBe(200)
            })

            it('compares hostnames case-insensitively', async () => {
                const target = await build({
                    allowedHosts: ['MCP.Example.com'],
                })

                const res = await listTools(target)
                    .set('Host', 'mcp.example.COM')
                    .send(legacyCall(1, 'tools/list'))

                expect(res.status).toBe(200)
            })

            it('accepts any host when the list contains *', async () => {
                const target = await build({ allowedHosts: ['*'] })

                const res = await listTools(target)
                    .set('Host', 'evil.example.com')
                    .send(legacyCall(1, 'tools/list'))

                expect(res.status).toBe(200)
            })

            it('runs before the Origin check', async () => {
                await request(origin)
                    .post('/mcp')
                    .set('Host', 'evil.example.com')
                    .set('Origin', 'https://evil.example.com')
                    .send(legacyCall(1, 'tools/list'))

                expect(Metrics.recordRejectedRequest).toHaveBeenCalledTimes(1)
                expect(Metrics.recordRejectedRequest).toHaveBeenCalledWith(
                    'invalid_host'
                )
            })
        })

        describe('request body size', () => {
            it('answers 413 to bodies over the limit', async () => {
                const factory = jest.fn(serverFactory)
                const customApp = express()
                extra = {
                    app: customApp,
                    controller: new StreamableHttpController(
                        customApp,
                        factory,
                        logger,
                        {
                            allowedOrigins: [],
                            maxRequestBodySize: 1024,
                        }
                    ),
                }

                const res = await listTools(await serveLocal(customApp)).send(
                    legacyCall(1, 'tools/call', {
                        name: 'sleep',
                        arguments: { tag: 'x'.repeat(2048), ms: 1 },
                    })
                )

                expect(res.status).toBe(413)
                expect(factory).not.toHaveBeenCalled()
                expect(Metrics.recordMcpRequest).toHaveBeenCalledWith(
                    'streamable-http',
                    'error'
                )
            })

            it('accepts bodies under the limit', async () => {
                const target = await build({ maxRequestBodySize: 4096 })

                const res = await listTools(target).send(
                    legacyCall(1, 'tools/call', {
                        name: 'sleep',
                        arguments: { tag: 'x'.repeat(2048), ms: 1 },
                    })
                )

                expect(res.status).toBe(200)
            })
        })

        describe('rate limiter', () => {
            it('runs after the Host and Origin checks', async () => {
                const limiter = jest.fn<
                    ReturnType<RequestHandler>,
                    Parameters<RequestHandler>
                >((_req, _res, next) => next())
                const target = await build({
                    allowedHosts: LOCALHOST,
                    rateLimiter: limiter,
                })

                await request(target)
                    .post('/mcp')
                    .set('Origin', 'https://evil.example.com')
                    .send(legacyCall(1, 'tools/list'))
                await request(target)
                    .post('/mcp')
                    .set('Host', 'evil.example.com')
                    .send(legacyCall(1, 'tools/list'))
                expect(limiter).not.toHaveBeenCalled()

                const res = await listTools(target).send(
                    legacyCall(1, 'tools/list')
                )
                expect(res.status).toBe(200)
                expect(limiter).toHaveBeenCalledTimes(1)
            })

            it('can stop the request before the MCP handler', async () => {
                const factory = jest.fn(serverFactory)
                const customApp = express()
                extra = {
                    app: customApp,
                    controller: new StreamableHttpController(
                        customApp,
                        factory,
                        logger,
                        {
                            allowedOrigins: [],
                            rateLimiter: (_req, res) => {
                                res.status(429).end()
                            },
                        }
                    ),
                }

                const res = await listTools(await serveLocal(customApp)).send(
                    legacyCall(1, 'tools/list')
                )

                expect(res.status).toBe(429)
                expect(factory).not.toHaveBeenCalled()
                expect(Metrics.recordError).toHaveBeenCalledWith('client')
            })
        })
    })
})

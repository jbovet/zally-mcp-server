import request from 'supertest'
import { closeLocalServers, serveLocal } from './testing/serveLocal'
import { McpServer } from '@modelcontextprotocol/server'
import { App, AppConfig, createApp } from './app'
import { AppLogger } from './utils/logger'
import { HealthStatus } from './services/healthCheckService'

const ACCEPT = 'application/json, text/event-stream'

const baseConfig: AppConfig = {
    allowedOrigins: ['https://allowed.example.com'],
    allowedHosts: ['localhost', '127.0.0.1', '[::1]'],
    trustProxy: false,
    maxRequestBodySize: 4 * 1024 * 1024,
    rateLimit: { windowMs: 60_000, max: 100 },
    metrics: {},
}

const healthy: HealthStatus = {
    status: 'ok',
    uptime: 1,
    timestamp: '2026-01-01T00:00:00.000Z',
    services: { apiLinter: { status: 'ok', lastChecked: '' } },
    version: '1.0.0',
}

const listTools = {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/list',
    params: {},
}

describe('createApp', () => {
    afterEach(closeLocalServers)

    let logger: jest.Mocked<AppLogger>
    let getHealth: jest.Mock
    let current: App | undefined

    /** Builds the app and serves it; returns its base URL. */
    const build = async (overrides: Partial<AppConfig> = {}) => {
        current = createApp({
            config: { ...baseConfig, ...overrides },
            logger,
            healthCheckService: { getHealth },
            mcpServerFactory: () =>
                new McpServer({ name: 'test', version: '1.0.0' }),
        })
        return serveLocal(current.app)
    }

    const mcp = (url: string) =>
        request(url)
            .post('/mcp')
            .set('Accept', ACCEPT)
            .set('MCP-Protocol-Version', '2025-06-18')

    beforeEach(() => {
        logger = {
            error: jest.fn(),
            warn: jest.fn(),
            info: jest.fn(),
            http: jest.fn(),
            debug: jest.fn(),
        } as unknown as jest.Mocked<AppLogger>
        getHealth = jest.fn().mockResolvedValue(healthy)
    })

    afterEach(async () => {
        await current?.close()
        current = undefined
    })

    describe('security headers', () => {
        it('sends hardening headers and hides X-Powered-By', async () => {
            const res = await request(await build()).get('/health')

            expect(res.headers['x-powered-by']).toBeUndefined()
            expect(res.headers['x-content-type-options']).toBe('nosniff')
            expect(res.headers['x-frame-options']).toBe('SAMEORIGIN')
            // HSTS belongs to the TLS terminator in front of the server
            expect(res.headers['strict-transport-security']).toBeUndefined()
            expect(res.headers['content-security-policy']).toContain(
                "default-src 'self'"
            )
        })

        it('also sends them on /mcp responses', async () => {
            const res = await mcp(await build()).send(listTools)

            expect(res.status).toBe(200)
            expect(res.headers['x-content-type-options']).toBe('nosniff')
            expect(res.headers['x-powered-by']).toBeUndefined()
        })
    })

    describe('CORS', () => {
        it('answers preflights from allowed origins', async () => {
            const res = await request(await build())
                .options('/mcp')
                .set('Origin', 'https://allowed.example.com')
                .set('Access-Control-Request-Method', 'POST')

            expect(res.status).toBe(204)
            expect(res.headers['access-control-allow-origin']).toBe(
                'https://allowed.example.com'
            )
        })
    })

    describe('/health', () => {
        it('is not subject to the Host check, so probes by IP work', async () => {
            const res = await request(await build())
                .get('/health')
                .set('Host', '10.1.2.3:3000')

            expect(res.status).toBe(200)
            expect(res.body.status).toBe('ok')
        })

        it('does not return internal error details', async () => {
            getHealth.mockRejectedValue(
                new Error('connect ECONNREFUSED 10.0.0.5:8080')
            )

            const res = await request(await build()).get('/health')

            expect(res.status).toBe(500)
            expect(res.body.status).toBe('unhealthy')
            expect(JSON.stringify(res.body)).not.toContain('10.0.0.5')
            expect(logger.error).toHaveBeenCalled()
        })
    })

    describe('/mcp', () => {
        it('applies the configured Host allowlist', async () => {
            const app = await build({ allowedHosts: ['mcp.example.com'] })

            const denied = await mcp(app)
                .set('Host', 'localhost:3000')
                .send(listTools)
            const allowed = await mcp(app)
                .set('Host', 'mcp.example.com')
                .send(listTools)

            expect(denied.status).toBe(403)
            expect(allowed.status).toBe(200)
        })

        it('applies the configured rate limit', async () => {
            const app = await build({ rateLimit: { windowMs: 60_000, max: 2 } })

            const statuses = []
            for (let i = 0; i < 3; i++) {
                statuses.push((await mcp(app).send(listTools)).status)
            }

            expect(statuses).toEqual([200, 200, 429])
        })

        it('does not rate limit /health or /metrics', async () => {
            const app = await build({ rateLimit: { windowMs: 60_000, max: 1 } })

            await mcp(app).send(listTools)
            const health = await request(app).get('/health')
            const metrics = await request(app).get('/metrics')

            expect(health.status).toBe(200)
            expect(metrics.status).toBe(200)
        })

        it('uses the client IP from X-Forwarded-For when the proxy is trusted', async () => {
            const app = await build({
                trustProxy: 1,
                rateLimit: { windowMs: 60_000, max: 1 },
            })

            const a = await mcp(app)
                .set('X-Forwarded-For', '203.0.113.1')
                .send(listTools)
            const b = await mcp(app)
                .set('X-Forwarded-For', '203.0.113.2')
                .send(listTools)

            expect([a.status, b.status]).toEqual([200, 200])
        })

        it('ignores X-Forwarded-For when the proxy is not trusted', async () => {
            // express-rate-limit reports the likely misconfiguration once
            const consoleError = jest
                .spyOn(console, 'error')
                .mockImplementation(() => undefined)
            const app = await build({ rateLimit: { windowMs: 60_000, max: 1 } })

            await mcp(app).set('X-Forwarded-For', '203.0.113.1').send(listTools)
            const res = await mcp(app)
                .set('X-Forwarded-For', '203.0.113.2')
                .send(listTools)

            expect(res.status).toBe(429)
            expect(consoleError).toHaveBeenCalledWith(
                expect.objectContaining({
                    code: 'ERR_ERL_UNEXPECTED_X_FORWARDED_FOR',
                })
            )
            consoleError.mockRestore()
        })

        it('applies the configured body size limit', async () => {
            const app = await build({ maxRequestBodySize: 64 })

            const res = await mcp(app).send({
                ...listTools,
                params: { padding: 'x'.repeat(128) },
            })

            expect(res.status).toBe(413)
        })
    })

    describe('/metrics', () => {
        it('requires the configured token', async () => {
            const app = await build({ metrics: { token: 'scrape-me' } })

            const denied = await request(app).get('/metrics')
            const allowed = await request(app)
                .get('/metrics')
                .set('Authorization', 'Bearer scrape-me')

            expect(denied.status).toBe(401)
            expect(allowed.status).toBe(200)
            expect(allowed.text).toContain('mcp_requests_total')
        })
    })
})

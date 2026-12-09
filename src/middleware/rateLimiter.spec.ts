import express from 'express'
import request from 'supertest'
import { closeLocalServers, serveLocal } from '../testing/serveLocal'
import { createRateLimiter } from './rateLimiter'
import { AppLogger } from '../utils/logger'
import { Metrics } from '../utils/metrics'

jest.mock('../utils/metrics', () => ({
    Metrics: { recordRejectedRequest: jest.fn() },
}))

describe('createRateLimiter', () => {
    afterEach(closeLocalServers)

    let logger: jest.Mocked<AppLogger>

    const appWith = async (
        max: number,
        trustProxy: boolean | number = false
    ) => {
        const app = express()
        app.set('trust proxy', trustProxy)
        const limiter = createRateLimiter({ windowMs: 60_000, max }, logger)
        if (limiter) {
            app.use(limiter)
        }
        app.post('/mcp', (_req, res) => {
            res.json({ ok: true })
        })
        return serveLocal(app)
    }

    beforeEach(() => {
        jest.clearAllMocks()
        logger = { warn: jest.fn() } as unknown as jest.Mocked<AppLogger>
    })

    it('is disabled when max is 0', () => {
        expect(createRateLimiter({ windowMs: 1000, max: 0 }, logger)).toBe(
            undefined
        )
    })

    it('lets requests through up to the limit and sends RateLimit headers', async () => {
        const url = await appWith(2)

        const first = await request(url).post('/mcp')
        const second = await request(url).post('/mcp')

        expect([first.status, second.status]).toEqual([200, 200])
        expect(second.headers['ratelimit-policy']).toContain('q=2')
        expect(second.headers['ratelimit']).toContain('r=0')
        expect(Metrics.recordRejectedRequest).not.toHaveBeenCalled()
    })

    it('answers 429 with a JSON-RPC error and Retry-After over the limit', async () => {
        const url = await appWith(1)

        await request(url).post('/mcp')
        const res = await request(url).post('/mcp')

        expect(res.status).toBe(429)
        expect(res.body).toEqual({
            jsonrpc: '2.0',
            error: {
                code: -32000,
                message: 'Too many requests, please retry later',
            },
            id: null,
        })
        expect(Number(res.headers['retry-after'])).toBeGreaterThan(0)
        expect(Metrics.recordRejectedRequest).toHaveBeenCalledWith('rate_limit')
        expect(logger.warn).toHaveBeenCalledWith(
            'Rate limit exceeded',
            expect.objectContaining({ method: 'POST', path: '/mcp' })
        )
    })

    it('counts each client separately behind a trusted proxy', async () => {
        const url = await appWith(1, 1)

        const a1 = await request(url)
            .post('/mcp')
            .set('X-Forwarded-For', '203.0.113.1')
        const b1 = await request(url)
            .post('/mcp')
            .set('X-Forwarded-For', '203.0.113.2')
        const a2 = await request(url)
            .post('/mcp')
            .set('X-Forwarded-For', '203.0.113.1')

        expect([a1.status, b1.status, a2.status]).toEqual([200, 200, 429])
    })
})

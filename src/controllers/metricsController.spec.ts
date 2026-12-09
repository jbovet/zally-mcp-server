import { MetricsController } from './metricsController'
import express, { Express, Request, Response } from 'express'
import request from 'supertest'
import { closeLocalServers, serveLocal } from '../testing/serveLocal'
import { Metrics } from '../utils/metrics'
import { AppLogger } from '../utils/logger'

// Mock dependencies
jest.mock('../utils/metrics', () => ({
    Metrics: {
        getMetrics: jest.fn(),
    },
}))

jest.mock('../utils/logger', () => ({
    AppLogger: jest.fn().mockImplementation(() => ({
        debug: jest.fn(),
        error: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
    })),
}))

describe('MetricsController', () => {
    afterEach(closeLocalServers)

    let mockApp: Partial<Express>
    let mockLogger: AppLogger
    let mockRequest: Partial<Request>
    let mockResponse: Partial<Response>
    let mockGetHandler: jest.Mock

    beforeEach(() => {
        jest.clearAllMocks()

        // Setup mock request and response
        mockRequest = {
            ip: '127.0.0.1',
        }

        mockResponse = {
            setHeader: jest.fn(),
            send: jest.fn(),
            status: jest.fn().mockReturnThis(),
        }

        // Setup mock Express app
        mockGetHandler = jest.fn()
        mockApp = {
            get: mockGetHandler,
        }

        // Setup mock logger
        mockLogger = new (jest.requireMock(
            '../utils/logger'
        ).AppLogger)() as AppLogger

        // Initialize controller
        new MetricsController(mockApp as Express, mockLogger)
    })

    it('should register the metrics endpoint on initialization', () => {
        // Verify that the endpoint was registered
        expect(mockGetHandler).toHaveBeenCalledWith(
            '/metrics',
            expect.any(Function),
            expect.any(Function)
        )
        expect(mockLogger.debug).toHaveBeenCalledWith(
            'MetricsEndpoint initialized'
        )
    })

    it('should return metrics data when endpoint is called', async () => {
        // Mock metrics data
        const mockMetricsData = 'mock prometheus metrics data'
        ;(Metrics.getMetrics as jest.Mock).mockResolvedValue(mockMetricsData)

        // Get the registered handler function
        const handlerFn = mockGetHandler.mock.calls[0].at(-1)

        // Call the handler
        await handlerFn(mockRequest, mockResponse)

        // Verify response
        expect(Metrics.getMetrics).toHaveBeenCalled()
        expect(mockResponse.setHeader).toHaveBeenCalledWith(
            'Content-Type',
            'text/plain'
        )
        expect(mockResponse.send).toHaveBeenCalledWith(mockMetricsData)
        expect(mockLogger.debug).toHaveBeenCalledWith(
            'Metrics requested',
            expect.objectContaining({
                remoteAddress: '127.0.0.1',
                contentLength: mockMetricsData.length,
            })
        )
    })

    it('should handle errors when metrics generation fails', async () => {
        // Mock error
        const mockError = new Error('Failed to generate metrics')
        ;(Metrics.getMetrics as jest.Mock).mockRejectedValue(mockError)

        // Get the registered handler function
        const handlerFn = mockGetHandler.mock.calls[0].at(-1)

        // Call the handler
        await handlerFn(mockRequest, mockResponse)

        // Verify error handling
        expect(mockLogger.error).toHaveBeenCalledWith(
            'Error generating metrics',
            expect.objectContaining({
                error: mockError,
            })
        )
        expect(mockResponse.status).toHaveBeenCalledWith(500)
        expect(mockResponse.send).toHaveBeenCalledWith(
            'Error generating metrics'
        )
    })

    it('should use the application logger provided in constructor', () => {
        // Create a new logger
        const newLogger = new (jest.requireMock(
            '../utils/logger'
        ).AppLogger)() as AppLogger

        // Clear previous calls
        jest.clearAllMocks()

        // Create new controller with new logger
        new MetricsController(mockApp as Express, newLogger)

        // Verify the new logger was used
        expect(newLogger.debug).toHaveBeenCalledWith(
            'MetricsEndpoint initialized'
        )
    })

    describe('bearer token', () => {
        const TOKEN = 's3cret-token'
        let url: string

        beforeEach(async () => {
            ;(Metrics.getMetrics as jest.Mock).mockResolvedValue('metrics 1')
            const app = express()
            new MetricsController(app, mockLogger, { token: TOKEN })
            url = await serveLocal(app)
        })

        it('serves metrics with the right token', async () => {
            const res = await request(url)
                .get('/metrics')
                .set('Authorization', `Bearer ${TOKEN}`)

            expect(res.status).toBe(200)
            expect(res.text).toBe('metrics 1')
        })

        it('accepts the scheme in any case', async () => {
            const res = await request(url)
                .get('/metrics')
                .set('Authorization', `bearer ${TOKEN}`)

            expect(res.status).toBe(200)
        })

        it.each([
            ['no Authorization header', undefined],
            ['a wrong token', 'Bearer wrong'],
            ['a token prefix', `Bearer ${TOKEN.slice(0, 4)}`],
            ['another scheme', `Basic ${TOKEN}`],
            ['a missing token', 'Bearer'],
        ])('answers 401 to %s', async (_case, header) => {
            const req = request(url).get('/metrics')
            const res = await (header ? req.set('Authorization', header) : req)

            expect(res.status).toBe(401)
            expect(res.headers['www-authenticate']).toBe(
                'Bearer realm="metrics"'
            )
            expect(res.text).not.toContain('metrics 1')
            expect(Metrics.getMetrics).not.toHaveBeenCalled()
        })

        it('stays open when no token is configured', async () => {
            const openApp = express()
            new MetricsController(openApp, mockLogger)

            const res = await request(await serveLocal(openApp)).get('/metrics')

            expect(res.status).toBe(200)
        })
    })
})

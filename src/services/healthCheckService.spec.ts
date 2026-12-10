import { readFileSync } from 'node:fs'
import path from 'node:path'
import { HealthCheckService } from './healthCheckService'
import { ApiLinterService } from './apiLinterService'
import { AppLogger } from '../utils/logger'
import { VERSION } from '../version'

describe('HealthCheckService', () => {
    let healthCheckService: HealthCheckService
    let mockApiLinterService: jest.Mocked<ApiLinterService>
    let mockLogger: jest.Mocked<AppLogger>

    beforeEach(() => {
        jest.clearAllMocks()

        // Mock ApiLinterService
        mockApiLinterService = {
            checkAvailability: jest.fn(),
            validateSpecification: jest.fn(),
            validateSpecificationIgnoringRules: jest.fn(),
            formatLinterResults: jest.fn(),
        } as unknown as jest.Mocked<ApiLinterService>

        // Mock logger
        mockLogger = {
            error: jest.fn(),
            warn: jest.fn(),
            info: jest.fn(),
            http: jest.fn(),
            debug: jest.fn(),
            verbose: jest.fn(),
        } as unknown as jest.Mocked<AppLogger>

        // Create service instance with mocks
        healthCheckService = new HealthCheckService(
            mockApiLinterService,
            mockLogger,
            { checkIntervalMs: 100 } // Use a short interval for testing
        )
    })

    describe('getHealth', () => {
        it('should return healthy status when API Linter is available', async () => {
            // Setup mock to return successfully
            mockApiLinterService.checkAvailability.mockResolvedValue(undefined)

            // Force a check to ensure status is updated
            await healthCheckService.forceCheck()

            // Get health status
            const health = await healthCheckService.getHealth()

            // Verify status is ok
            expect(health.status).toBe('ok')
            expect(health.services.apiLinter.status).toBe('ok')
            expect(health.services.apiLinter.message).toContain('available')

            // Verify uptime and timestamps
            expect(health.uptime).toBeGreaterThanOrEqual(0)
            expect(new Date(health.timestamp)).toBeInstanceOf(Date)
            expect(
                new Date(health.services.apiLinter.lastChecked)
            ).toBeInstanceOf(Date)

            // Verify logging occurred
            expect(mockLogger.debug).toHaveBeenCalledWith(
                'API Linter health check successful'
            )
        })

        it('reports the version of package.json, also outside npm run', async () => {
            // `node target/server.js` (as in Docker) sets no npm_package_version
            const saved = process.env.npm_package_version
            delete process.env.npm_package_version
            try {
                mockApiLinterService.checkAvailability.mockResolvedValue(
                    undefined
                )

                const health = await healthCheckService.getHealth()

                const { version } = JSON.parse(
                    readFileSync(
                        path.resolve(__dirname, '../../package.json'),
                        'utf8'
                    )
                )
                expect(health.version).toBe(version)
                expect(health.version).toBe(VERSION)
            } finally {
                if (saved !== undefined) {
                    process.env.npm_package_version = saved
                }
            }
        })

        it('should return unhealthy status when API Linter is unavailable', async () => {
            // Setup mock to throw an error
            const testError = new Error('Connection refused')
            mockApiLinterService.checkAvailability.mockRejectedValue(testError)

            // Force a check to ensure status is updated
            await healthCheckService.forceCheck()

            // Get health status
            const health = await healthCheckService.getHealth()

            // Verify status is unhealthy
            expect(health.status).toBe('unhealthy')
            expect(health.services.apiLinter.status).toBe('unhealthy')
            // /health is public: the cause is logged, not returned
            expect(health.services.apiLinter.message).toBe(
                'API Linter service unavailable'
            )

            // Verify logging occurred
            expect(mockLogger.warn).toHaveBeenCalledWith(
                'API Linter health check failed',
                { error: 'Connection refused' }
            )
        })

        it('should not check API Linter status if interval has not passed', async () => {
            // Setup initial successful check
            mockApiLinterService.checkAvailability.mockResolvedValue(undefined)
            await healthCheckService.forceCheck()

            // Reset the mock to verify it's not called again
            mockApiLinterService.checkAvailability.mockClear()

            // Get health status immediately (before interval passes)
            await healthCheckService.getHealth()

            // Verify the checkAvailability method wasn't called again
            expect(
                mockApiLinterService.checkAvailability
            ).not.toHaveBeenCalled()
        })

        it('should check API Linter status if interval has passed', async () => {
            // Setup initial successful check
            mockApiLinterService.checkAvailability.mockResolvedValue(undefined)
            await healthCheckService.forceCheck()

            // Reset the mock to verify it's called again
            mockApiLinterService.checkAvailability.mockClear()

            // Wait for interval to pass
            await new Promise((resolve) => setTimeout(resolve, 150))

            // Get health status after interval
            await healthCheckService.getHealth()

            // Verify the checkAvailability method was called again
            expect(mockApiLinterService.checkAvailability).toHaveBeenCalled()
        })
    })

    describe('forceCheck', () => {
        it('should immediately check API Linter status', async () => {
            // Setup mock
            mockApiLinterService.checkAvailability.mockResolvedValue(undefined)

            // Force check
            await healthCheckService.forceCheck()

            // Verify the checkAvailability method was called
            expect(mockApiLinterService.checkAvailability).toHaveBeenCalled()

            // Verify logging
            expect(mockLogger.debug).toHaveBeenCalledWith(
                'Checking API Linter service health'
            )
        })

        it('should handle errors during forced check', async () => {
            // Setup mock to throw
            const testError = new Error('Network error')
            mockApiLinterService.checkAvailability.mockRejectedValue(testError)

            // Force check
            await healthCheckService.forceCheck()

            // Verify error handling
            expect(mockLogger.warn).toHaveBeenCalledWith(
                'API Linter health check failed',
                { error: 'Network error' }
            )

            // Get health to verify status was updated
            const health = await healthCheckService.getHealth()
            expect(health.status).toBe('unhealthy')
        })
    })

    describe('concurrent checks', () => {
        it('sends one request to the API Linter for a burst of /health calls', async () => {
            let release!: () => void
            mockApiLinterService.checkAvailability.mockReturnValue(
                new Promise((resolve) => {
                    release = () => resolve()
                })
            )

            const burst = Promise.all(
                Array.from({ length: 20 }, () => healthCheckService.getHealth())
            )
            release()
            const results = await burst

            expect(
                mockApiLinterService.checkAvailability
            ).toHaveBeenCalledTimes(1)
            expect(results.every((r) => r.status === 'ok')).toBe(true)
        })

        it('checks again once the previous check has finished', async () => {
            mockApiLinterService.checkAvailability.mockResolvedValue(undefined)

            await healthCheckService.forceCheck()
            await healthCheckService.forceCheck()

            expect(
                mockApiLinterService.checkAvailability
            ).toHaveBeenCalledTimes(2)
        })
    })

    describe('request timeout', () => {
        it('bounds each check by 2 s by default', async () => {
            mockApiLinterService.checkAvailability.mockResolvedValue(undefined)

            await healthCheckService.forceCheck()

            expect(mockApiLinterService.checkAvailability).toHaveBeenCalledWith(
                2000
            )
        })

        it('uses the configured request timeout', async () => {
            mockApiLinterService.checkAvailability.mockResolvedValue(undefined)
            const service = new HealthCheckService(
                mockApiLinterService,
                mockLogger,
                { requestTimeoutMs: 750 }
            )

            await service.forceCheck()

            expect(mockApiLinterService.checkAvailability).toHaveBeenCalledWith(
                750
            )
        })
    })
})

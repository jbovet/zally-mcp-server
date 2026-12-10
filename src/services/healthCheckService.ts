/**
 * Service responsible for monitoring and reporting the health status of the application.
 * It performs periodic health checks on dependent services like the API Linter,
 * and provides an overall health status.
 *
 * @remarks
 * The health check is performed at a configurable interval to avoid unnecessary resource usage.
 * Between intervals, cached results are returned for performance.
 */
import { ApiLinterService } from './apiLinterService'
import { AppLogger } from '../utils/logger'
import { VERSION } from '../version'

/**
 * Represents the health status of the application and its services.
 *
 * @interface HealthStatus
 * @property {('ok'|'degraded'|'unhealthy')} status - The overall health status of the application.
 * @property {number} uptime - The uptime of the application in seconds.
 * @property {string} timestamp - The ISO timestamp when the health status was generated.
 * @property {object} services - The health status of individual services.
 * @property {object} services.apiLinter - The health status of the API Linter service.
 * @property {('ok'|'degraded'|'unhealthy')} services.apiLinter.status - The health status of the API Linter service.
 * @property {string} [services.apiLinter.message] - Optional message providing details about the API Linter service status.
 * @property {string} services.apiLinter.lastChecked - The ISO timestamp when the API Linter service was last checked.
 * @property {string} version - The version of the application.
 */
export interface HealthStatus {
    status: 'ok' | 'unhealthy'
    uptime: number
    timestamp: string
    services: {
        apiLinter: {
            status: 'ok' | 'unhealthy'
            message?: string
            lastChecked: string
        }
    }
    version: string
}

export interface HealthCheckOptions {
    /** How long a check result is reused, in ms. Default: 60000. */
    checkIntervalMs?: number
    /**
     * Timeout of the one request a check makes to the API Linter, in ms.
     * Keep it below the probe's timeout (3 s for the Docker HEALTHCHECK).
     * Default: 2000.
     */
    requestTimeoutMs?: number
}

/**
 * Service that handles application health checks
 */
export class HealthCheckService {
    private apiLinterService: ApiLinterService
    private logger: AppLogger
    private lastApiLinterCheck: Date | null = null
    private apiLinterStatus: 'ok' | 'unhealthy' = 'unhealthy'
    private apiLinterMessage?: string
    private checkIntervalMs: number
    private requestTimeoutMs: number
    private lastCheckTime: number = 0
    private inFlightCheck?: Promise<void>

    constructor(
        apiLinterService: ApiLinterService,
        logger: AppLogger,
        options: HealthCheckOptions = {}
    ) {
        this.apiLinterService = apiLinterService
        this.logger = logger
        this.checkIntervalMs = options.checkIntervalMs || 60000 // Default to 1 minute
        this.requestTimeoutMs = options.requestTimeoutMs || 2000
        this.logger.debug('HealthCheckService initialized', {
            checkIntervalMs: this.checkIntervalMs,
            requestTimeoutMs: this.requestTimeoutMs,
        })
    }

    /**
     * Gets the current health status of the application
     * Performs an actual check only if the interval has passed since last check
     */
    async getHealth(): Promise<HealthStatus> {
        const now = Date.now()

        // Check if we need to refresh the API Linter status based on interval
        if (now - this.lastCheckTime >= this.checkIntervalMs) {
            try {
                await this.runCheck()
                this.lastCheckTime = now
            } catch (error) {
                this.logger.error('Error during health check', { error })
            }
        }

        const status = this.determineOverallStatus()

        return {
            status,
            uptime: process.uptime(),
            timestamp: new Date().toISOString(),
            services: {
                apiLinter: {
                    status: this.apiLinterStatus,
                    message: this.apiLinterMessage,
                    lastChecked:
                        this.lastApiLinterCheck?.toISOString() || 'never',
                },
            },
            version: VERSION,
        }
    }

    /**
     * Forces an immediate check of the API Linter service availability
     */
    async forceCheck(): Promise<void> {
        await this.runCheck()
        this.lastCheckTime = Date.now()
    }

    /**
     * Runs one API Linter check at a time: callers that arrive while a check
     * is in flight wait for it. /health is public and not rate limited, so
     * otherwise a burst of requests on a stale status (or while the API
     * Linter is slow) would each send a request to the API Linter.
     */
    private runCheck(): Promise<void> {
        this.inFlightCheck ??= this.checkApiLinterHealth().finally(() => {
            this.inFlightCheck = undefined
        })
        return this.inFlightCheck
    }

    /**
     * Checks the health of the API Linter service with one lightweight
     * request, bounded by `requestTimeoutMs`: no retries and no circuit
     * breaker, so a probe gets its answer (200 or 503) in time.
     */
    private async checkApiLinterHealth(): Promise<void> {
        this.logger.debug('Checking API Linter service health')

        try {
            await this.apiLinterService.checkAvailability(this.requestTimeoutMs)

            this.apiLinterStatus = 'ok'
            this.apiLinterMessage = 'API Linter service is available'
            this.logger.debug('API Linter health check successful')
        } catch (error) {
            this.apiLinterStatus = 'unhealthy'
            // /health is public: the cause (addresses, upstream messages)
            // goes to the logs only.
            this.apiLinterMessage = 'API Linter service unavailable'

            this.logger.warn('API Linter health check failed', {
                error: error instanceof Error ? error.message : String(error),
            })
        }

        this.lastApiLinterCheck = new Date()
    }

    /**
     * Determines the overall status based on component statuses
     */
    private determineOverallStatus(): 'ok' | 'unhealthy' {
        if (this.apiLinterStatus === 'unhealthy') {
            return 'unhealthy'
        }
        return 'ok'
    }
}

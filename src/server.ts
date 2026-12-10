// First: OpenTelemetry must patch http and express before they load.
import './instrument'
import { loadConfigOrExit } from './config/config'
import { HealthCheckService } from './services/healthCheckService'
import { LoggerService, getLogger } from './utils/logger'
import { Metrics } from './utils/metrics'
import { createApp } from './app'
import { createServices } from './bootstrap'
import { isTelemetryStarted, shutdownTelemetry } from './telemetry'
import { createShutdown } from './shutdown'

/**
 * How long telemetry gets to flush before the process exits, in ms. The
 * process exits at most SHUTDOWN_TIMEOUT_MS plus this after the signal.
 */
const TELEMETRY_FLUSH_TIMEOUT_MS = 2000

async function main() {
    const config = loadConfigOrExit()
    try {
        // Initialize the logger (now configured for stdout)
        LoggerService.initialize(config)
        const logger = getLogger()

        logger.info('Starting API Linter MCP Server')
        logger.debug('Server configuration', {
            config: {
                ...config,
                url: '***',
                metrics: { token: config.metrics.token ? '***' : undefined },
            },
        })
        logger.info('Security settings', {
            allowedHosts: config.allowedHosts,
            allowedOrigins: config.allowedOrigins,
            trustProxy: config.trustProxy,
            maxRequestBodySize: config.maxRequestBodySize,
            rateLimit: config.rateLimit.max > 0 ? config.rateLimit : 'disabled',
            metricsAuth: config.metrics.token ? 'bearer token' : 'none',
        })
        logger.info(
            `OpenTelemetry ${isTelemetryStarted() ? 'enabled' : 'disabled'}`
        )

        const { apiLinterService, mcpService } = createServices(config, logger)

        // Create health check service
        const healthCheckService = new HealthCheckService(
            apiLinterService,
            logger,
            {
                checkIntervalMs: config.healthCheck.checkIntervalMs,
                requestTimeoutMs: config.healthCheck.requestTimeoutMs,
            }
        )

        // Force an initial health check with timeout
        try {
            logger.info('Performing initial health check')
            const initialCheckPromise = healthCheckService.forceCheck()

            // Use Promise.race to implement timeout
            const timeoutPromise = new Promise((_, reject) => {
                setTimeout(() => {
                    reject(
                        new Error(
                            `Initial health check timed out after ${config.healthCheck.initialCheckTimeoutMs}ms`
                        )
                    )
                }, config.healthCheck.initialCheckTimeoutMs)
            })

            await Promise.race([initialCheckPromise, timeoutPromise])
            logger.info('Initial health check completed successfully')
        } catch (error) {
            logger.warn('Initial health check failed, continuing startup', {
                error,
            })

            // Record error in metrics
            Metrics.recordError('server')
        }

        const { app, close: closeApp } = createApp({
            config,
            logger,
            healthCheckService,
            mcpServerFactory: () => mcpService.createServer(),
        })

        // Start the server
        const httpServer = app.listen(config.port, () => {
            logger.info(
                `MCP Server running in Streamable HTTP connections mode on endpoint http://localhost:${config.port}/mcp`
            )
            logger.info(
                `Health check available at http://localhost:${config.port}/health`
            )
            logger.info(
                `Metrics endpoint available at http://localhost:${config.port}/metrics`
            )
        })

        const shutdown = createShutdown({
            httpServer,
            timeoutMs: config.shutdownTimeoutMs,
            logger,
            closeApp,
            flushTelemetry: () => shutdownTelemetry(TELEMETRY_FLUSH_TIMEOUT_MS),
            exit: (code) => process.exit(code),
        })
        process.once('SIGTERM', () => shutdown('SIGTERM'))
        process.once('SIGINT', () => shutdown('SIGINT'))
    } catch (error) {
        // If logger is initialized, use it; otherwise fallback to console
        try {
            const logger = getLogger()
            logger.error('Error starting server:', error)

            // Record server error in metrics
            Metrics.recordError('server')
        } catch {
            console.error('Error starting server:', error)
        }

        process.exit(1)
    }
}

// Handle uncaught exceptions and unhandled promise rejections
process.on('uncaughtException', (error) => {
    try {
        const logger = getLogger()
        logger.error('Uncaught exception:', error)

        // Record server error in metrics
        Metrics.recordError('server')
    } catch {
        console.error('Uncaught exception:', error)
    }

    process.exit(1)
})

process.on('unhandledRejection', (reason, promise) => {
    try {
        const logger = getLogger()
        logger.error('Unhandled promise rejection:', { reason, promise })

        // Record server error in metrics
        Metrics.recordError('server')
    } catch {
        console.error('Unhandled promise rejection:', reason)
    }
})

main()

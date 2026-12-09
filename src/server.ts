import { config } from './config/config'
import { ApiLinterHTTPClient } from './utils/apiLinterHttpClient'
import { ApiLinterRepository } from './repositories/apiLinterRepository'
import { ApiLinterService } from './services/apiLinterService'
import { McpService } from './services/mcpService'
import { HealthCheckService } from './services/healthCheckService'
import { LoggerService, getLogger } from './utils/logger'
import { Metrics } from './utils/metrics'
import { createApp } from './app'

async function main() {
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

        const apiLinterHttpClient = new ApiLinterHTTPClient(config.url, {
            timeout: config.apiLinter.timeout,
            retryOptions: config.apiLinter.retry,
            circuitBreakerOptions: config.apiLinter.circuitBreaker,
            logger,
        })

        const apiLinterRepository = new ApiLinterRepository(apiLinterHttpClient)
        const apiLinterService = new ApiLinterService(
            apiLinterRepository,
            logger
        )
        const mcpService = new McpService(apiLinterService, logger)

        // Create health check service
        const healthCheckService = new HealthCheckService(
            apiLinterService,
            logger,
            { checkIntervalMs: config.healthCheck.checkIntervalMs }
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

        // Graceful shutdown
        const shutdown = (signal: string) => {
            logger.info(`Received ${signal}, shutting down`)
            closeApp()
                .catch((error) =>
                    logger.error('Error closing MCP handler', { error })
                )
                .finally(() => httpServer.close(() => process.exit(0)))
        }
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

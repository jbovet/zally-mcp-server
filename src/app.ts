import express, { Express } from 'express'
import cors from 'cors'
import helmet from 'helmet'
import { McpServerFactory } from '@modelcontextprotocol/server'
import { Config } from './config/config'
import { HealthCheckService } from './services/healthCheckService'
import { StreamableHttpController } from './controllers/streamableHttpController'
import { MetricsController } from './controllers/metricsController'
import { metricsMiddleware } from './middleware/metricsMiddleware'
import { createRateLimiter } from './middleware/rateLimiter'
import { AppLogger } from './utils/logger'
import { Metrics } from './utils/metrics'
import { createOpenApiDocument, OPENAPI_DOCUMENT_PATH } from './docs/openapi'

export type AppConfig = Pick<
    Config,
    | 'allowedOrigins'
    | 'allowedHosts'
    | 'trustProxy'
    | 'maxRequestBodySize'
    | 'rateLimit'
    | 'metrics'
>

export interface AppDependencies {
    config: AppConfig
    logger: AppLogger
    healthCheckService: Pick<HealthCheckService, 'getHealth'>
    /** Builds a new MCP server for each /mcp request. */
    mcpServerFactory: McpServerFactory
}

export interface App {
    app: Express
    /** Stops in-flight MCP exchanges. Call on shutdown. */
    close: () => Promise<void>
}

/**
 * Builds the Express application: security headers, CORS, metrics,
 * request logging, and the /health, /metrics, /openapi.json and /mcp
 * endpoints.
 */
export function createApp({
    config,
    logger,
    healthCheckService,
    mcpServerFactory,
}: AppDependencies): App {
    const app = express()

    // Client IPs (rate limiting, logs) come from X-Forwarded-For only when
    // the proxy in front is trusted.
    app.set('trust proxy', config.trustProxy)

    // Security headers (also removes X-Powered-By). The server only returns
    // JSON and SSE, so the strict defaults do not get in the way. HSTS is
    // left to whatever terminates TLS in front: this server speaks plain HTTP
    // and does not own the domain's subdomain policy.
    app.use(helmet({ strictTransportSecurity: false }))

    app.use(
        cors({
            origin: config.allowedOrigins,
            methods: ['OPTIONS', 'POST', 'GET'],
        })
    )

    // Add metrics middleware to track all HTTP requests
    app.use(metricsMiddleware)

    // Add request logging middleware
    app.use((req, res, next) => {
        const start = Date.now()

        res.on('finish', () => {
            const duration = Date.now() - start
            logger.http(
                `${req.method} ${req.originalUrl} ${res.statusCode} - ${duration}ms`
            )
        })

        next()
    })

    // Health check endpoint. Not subject to the Host check, so orchestrator
    // probes that reach the pod by IP keep working.
    app.get('/health', async (_req, res) => {
        try {
            const health = await healthCheckService.getHealth()
            res.status(health.status === 'ok' ? 200 : 503).json(health)
        } catch (error) {
            logger.error('Error getting health status', { error })
            Metrics.recordError('server')

            res.status(500).json({
                status: 'unhealthy',
                uptime: process.uptime(),
                timestamp: new Date().toISOString(),
            })
        }
    })

    new MetricsController(app, logger, { token: config.metrics.token })

    // OpenAPI description of these endpoints. Built once: it does not change
    // while the server runs.
    const openApiDocument = createOpenApiDocument()
    app.get(OPENAPI_DOCUMENT_PATH, (_req, res) => {
        res.json(openApiDocument)
    })

    const mcpController = new StreamableHttpController(
        app,
        mcpServerFactory,
        logger,
        {
            allowedOrigins: config.allowedOrigins,
            allowedHosts: config.allowedHosts,
            maxRequestBodySize: config.maxRequestBodySize,
            rateLimiter: createRateLimiter(config.rateLimit, logger),
        }
    )

    return { app, close: () => mcpController.close() }
}

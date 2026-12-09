import { Express, NextFunction, Request, Response } from 'express'
import {
    createMcpHandler,
    McpHttpHandler,
    McpServerFactory,
} from '@modelcontextprotocol/server'
import {
    NodeMcpRequestHandler,
    toNodeHandler,
} from '@modelcontextprotocol/node'
import { AppLogger } from '../utils/logger'
import { Metrics } from '../utils/metrics'

/**
 * Controller that serves the MCP endpoint over Streamable HTTP.
 *
 * Uses the MCP SDK v2 `createMcpHandler`, which:
 * - serves the 2026-07-28 protocol revision (per-request envelope, `server/discover`);
 * - falls back to stateless serving for 2025-era clients (`initialize` handshake),
 *   answering GET/DELETE with 405 because no sessions are kept;
 * - builds a fresh server instance for every request, so concurrent requests
 *   never share protocol state.
 *
 * Adds Origin validation (DNS rebinding protection) and Prometheus metrics.
 */
export class StreamableHttpController {
    static readonly MCP_ENDPOINT = '/mcp'

    private readonly logger: AppLogger
    private readonly allowedOrigins: ReadonlySet<string>
    private readonly handler: McpHttpHandler
    private readonly nodeHandler: NodeMcpRequestHandler

    /**
     * Creates the controller and registers the `/mcp` route.
     * @param app - The Express application instance
     * @param serverFactory - Builds a new MCP server for each request
     * @param logger - The application logger
     * @param allowedOrigins - Origins allowed to call the endpoint from a browser
     */
    constructor(
        app: Express,
        serverFactory: McpServerFactory,
        logger: AppLogger,
        allowedOrigins: string[]
    ) {
        this.logger = logger
        this.allowedOrigins = new Set(allowedOrigins)

        this.handler = createMcpHandler(serverFactory, {
            legacy: 'stateless',
            onerror: (error) => {
                this.logger.error('MCP handler error', {
                    error: error.message,
                    stack: error.stack,
                })
                Metrics.recordError('server')
            },
            logger: {
                debug: (...args: unknown[]) =>
                    this.logger.debug('MCP SDK', { args }),
                warn: (...args: unknown[]) =>
                    this.logger.warn('MCP SDK', { args }),
            },
        })

        this.nodeHandler = toNodeHandler(this.handler, {
            onerror: (error) => {
                this.logger.error('Error adapting MCP request', {
                    error: error.message,
                    stack: error.stack,
                })
                Metrics.recordError('server')
            },
        })

        app.all(
            StreamableHttpController.MCP_ENDPOINT,
            this.validateOrigin.bind(this),
            this.handleMcpRequest.bind(this)
        )
        this.logger.debug('StreamableHttpController initialized')
    }

    /**
     * Stops in-flight 2026-07-28 exchanges. Call on shutdown.
     */
    async close(): Promise<void> {
        await this.handler.close()
    }

    /**
     * Rejects requests whose Origin header is not in the allowed list, to
     * prevent DNS rebinding attacks. Requests without an Origin header
     * (non-browser clients such as curl or MCP hosts) are allowed.
     */
    private validateOrigin(
        req: Request,
        res: Response,
        next: NextFunction
    ): void {
        const origin = req.headers.origin
        if (!origin || this.allowedOrigins.has(origin)) {
            next()
            return
        }

        this.logger.warn('Origin validation failed', { origin })
        Metrics.recordError('client')
        Metrics.recordMcpRequest('streamable-http', 'error')
        res.status(403).json({
            jsonrpc: '2.0',
            error: { code: -32000, message: 'Forbidden: Invalid origin' },
            id: null,
        })
    }

    /**
     * Hands the request to the MCP SDK and records metrics when it finishes.
     */
    private async handleMcpRequest(req: Request, res: Response): Promise<void> {
        const requestId = req.headers['x-request-id'] || `req-${Date.now()}`
        const startTime = Date.now()

        res.on('finish', () => {
            const status = res.statusCode < 400 ? 'success' : 'error'
            Metrics.recordMcpRequest('streamable-http', status)
            if (res.statusCode >= 400 && res.statusCode < 500) {
                Metrics.recordError('client')
            }
            this.logger.debug('MCP request finished', {
                requestId,
                method: req.method,
                statusCode: res.statusCode,
                duration: `${Date.now() - startTime}ms`,
            })
        })

        await this.nodeHandler(req, res)
    }
}

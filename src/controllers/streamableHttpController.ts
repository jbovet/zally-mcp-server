import {
    Express,
    NextFunction,
    Request,
    RequestHandler,
    Response,
} from 'express'
import {
    createMcpHandler,
    McpHttpHandler,
    McpServerFactory,
    validateHostHeader,
} from '@modelcontextprotocol/server'
import {
    NodeMcpRequestHandler,
    toNodeHandler,
} from '@modelcontextprotocol/node'
import { AppLogger } from '../utils/logger'
import { Metrics, RejectionReason } from '../utils/metrics'

export interface StreamableHttpControllerOptions {
    /** Exact Origin values allowed to call the endpoint from a browser. */
    allowedOrigins: string[]
    /**
     * Hostnames (port-agnostic) accepted in the Host header. Omit it or
     * include `'*'` to accept any host.
     */
    allowedHosts?: string[]
    /** Largest request body accepted, in bytes (SDK default: 4 MiB). */
    maxRequestBodySize?: number
    /** Runs after the Host and Origin checks, before the MCP handler. */
    rateLimiter?: RequestHandler
}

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
 * In front of the SDK it checks, in order: the Host header and the Origin
 * header (DNS rebinding protection), then the optional rate limiter. Every
 * request, rejected or not, is counted in the Prometheus metrics.
 */
export class StreamableHttpController {
    static readonly MCP_ENDPOINT = '/mcp'

    private readonly logger: AppLogger
    private readonly allowedOrigins: ReadonlySet<string>
    private readonly allowedHosts?: string[]
    private readonly handler: McpHttpHandler
    private readonly nodeHandler: NodeMcpRequestHandler

    /**
     * Creates the controller and registers the `/mcp` route.
     * @param app - The Express application instance
     * @param serverFactory - Builds a new MCP server for each request
     * @param logger - The application logger
     * @param options - Origin/Host allowlists, body size limit and rate limiter
     */
    constructor(
        app: Express,
        serverFactory: McpServerFactory,
        logger: AppLogger,
        options: StreamableHttpControllerOptions
    ) {
        this.logger = logger
        this.allowedOrigins = new Set(options.allowedOrigins)
        this.allowedHosts =
            options.allowedHosts && !options.allowedHosts.includes('*')
                ? options.allowedHosts.map((host) => host.toLowerCase())
                : undefined

        this.handler = createMcpHandler(serverFactory, {
            legacy: 'stateless',
            maxRequestBodySize: options.maxRequestBodySize,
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

        const chain: RequestHandler[] = [
            this.trackRequest.bind(this),
            this.validateHost.bind(this),
            this.validateOrigin.bind(this),
        ]
        if (options.rateLimiter) {
            chain.push(options.rateLimiter)
        }
        chain.push(this.handleMcpRequest.bind(this))

        app.all(StreamableHttpController.MCP_ENDPOINT, ...chain)
        this.logger.debug('StreamableHttpController initialized')
    }

    /**
     * Stops in-flight 2026-07-28 exchanges. Call on shutdown.
     */
    async close(): Promise<void> {
        await this.handler.close()
    }

    /**
     * Counts the request as in flight until its response finishes or the
     * connection closes, then records metrics and a debug log line, so
     * requests rejected by the checks below are counted too.
     */
    private trackRequest(
        req: Request,
        res: Response,
        next: NextFunction
    ): void {
        const requestId = req.headers['x-request-id'] || `req-${Date.now()}`
        const startTime = Date.now()

        // 'close' also covers clients that disconnect before the response
        // ends; whichever comes first ends the request, once
        const endRequest = Metrics.startMcpRequest(req.method)
        res.once('finish', endRequest)
        res.once('close', endRequest)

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

        next()
    }

    /**
     * Rejects requests whose Host header is not in the allowed list, to
     * prevent DNS rebinding attacks against servers reached as localhost.
     */
    private validateHost(
        req: Request,
        res: Response,
        next: NextFunction
    ): void {
        if (!this.allowedHosts) {
            next()
            return
        }

        const result = validateHostHeader(req.headers.host, this.allowedHosts)
        if (result.ok) {
            next()
            return
        }

        this.logger.warn('Host validation failed', {
            host: req.headers.host,
            reason: result.errorCode,
        })
        this.reject(res, 'invalid_host', 'Forbidden: Invalid Host header')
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
        this.reject(res, 'invalid_origin', 'Forbidden: Invalid origin')
    }

    /** Answers 403 with a JSON-RPC error and counts the rejection. */
    private reject(res: Response, reason: RejectionReason, message: string) {
        Metrics.recordRejectedRequest(reason)
        res.status(403).json({
            jsonrpc: '2.0',
            error: { code: -32000, message },
            id: null,
        })
    }

    /**
     * Hands the request to the MCP SDK.
     */
    private async handleMcpRequest(req: Request, res: Response): Promise<void> {
        await this.nodeHandler(req, res)
    }
}

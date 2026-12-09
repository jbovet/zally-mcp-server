import { RequestHandler } from 'express'
import { rateLimit } from 'express-rate-limit'
import { AppLogger } from '../utils/logger'
import { Metrics } from '../utils/metrics'

export interface RateLimiterOptions {
    /** Length of the window, in milliseconds. */
    windowMs: number
    /** Requests allowed per client IP in each window; 0 disables the limiter. */
    max: number
}

/**
 * Builds a per-client-IP rate limiter for the MCP endpoint, so a single
 * client cannot flood the API linter (Zally) behind this server.
 *
 * Clients over the limit get `429` with a JSON-RPC error body and a
 * `Retry-After` header. Counters are kept in memory: with several replicas
 * each one applies the limit on its own. Behind a reverse proxy, set Express
 * `trust proxy` so the limit applies to the client IP, not the proxy's.
 *
 * @returns The middleware, or `undefined` when `max` is 0 (disabled)
 */
export function createRateLimiter(
    options: RateLimiterOptions,
    logger: AppLogger
): RequestHandler | undefined {
    if (options.max === 0) {
        return undefined
    }

    return rateLimit({
        windowMs: options.windowMs,
        limit: options.max,
        standardHeaders: 'draft-8',
        legacyHeaders: false,
        handler: (req, res, _next, limiterOptions) => {
            logger.warn('Rate limit exceeded', {
                ip: req.ip,
                method: req.method,
                path: req.originalUrl,
            })
            Metrics.recordRejectedRequest('rate_limit')
            res.status(limiterOptions.statusCode).json({
                jsonrpc: '2.0',
                error: {
                    code: -32000,
                    message: 'Too many requests, please retry later',
                },
                id: null,
            })
        },
    })
}

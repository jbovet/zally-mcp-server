import { Request, Response, NextFunction } from 'express'
import { Metrics } from '../utils/metrics'

/**
 * Route label of requests that matched no route (404s, CORS preflights
 * answered by middleware). One fixed value, so scanners probing random paths
 * cannot create a series per path.
 */
export const UNMATCHED_ROUTE = 'unmatched'

/**
 * Express middleware to track HTTP request metrics
 *
 * This middleware measures:
 * - Request count by method, route, and status code
 * - Request duration in seconds
 *
 * The route is the matched route pattern (`/mcp`, `/items/:id`), read when
 * the response finishes: this middleware runs before routing, when it is not
 * known yet. Requests that matched no route get {@link UNMATCHED_ROUTE}.
 */
export function metricsMiddleware(
    req: Request,
    res: Response,
    next: NextFunction
) {
    const startTime = Date.now()

    const recordMetrics = () => {
        res.removeListener('finish', recordMetrics)
        res.removeListener('close', recordMetrics)

        const route = req.route
            ? req.baseUrl + String(req.route.path)
            : UNMATCHED_ROUTE
        Metrics.recordHttpRequest(
            req.method,
            route,
            res.statusCode,
            Date.now() - startTime
        )
    }

    // 'close' also covers aborted requests; whichever comes first records
    res.on('finish', recordMetrics)
    res.on('close', recordMetrics)

    next()
}

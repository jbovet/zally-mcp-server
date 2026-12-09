import { createHash, timingSafeEqual } from 'crypto'
import { Express, NextFunction, Request, Response } from 'express'
import { Metrics } from '../utils/metrics'
import { AppLogger } from '../utils/logger'

export interface MetricsControllerOptions {
    /** When set, requests must send `Authorization: Bearer <token>`. */
    token?: string
}

/** SHA-256 digest, so tokens of any length compare in constant time. */
const digest = (value: string): Buffer =>
    createHash('sha256').update(value).digest()

/**
 * Sets up metrics endpoints in the Express application
 *
 * This adds a /metrics endpoint that exposes Prometheus metrics in text format,
 * suitable for scraping by a Prometheus server. With a token configured the
 * endpoint requires it as a bearer token (Prometheus `authorization` /
 * `bearer_token` scrape setting).
 */
export class MetricsController {
    private app: Express
    private logger: AppLogger
    private readonly tokenDigest?: Buffer

    /**
     * Creates a new metrics endpoint handler
     * @param app - The Express application instance
     * @param logger - The application logger
     * @param options - Optional bearer token protecting the endpoint
     */
    constructor(
        app: Express,
        logger: AppLogger,
        options: MetricsControllerOptions = {}
    ) {
        this.app = app
        this.logger = logger
        this.tokenDigest = options.token ? digest(options.token) : undefined
        this.setupEndpoints()
        this.logger.debug('MetricsEndpoint initialized')
    }

    /**
     * Sets up the metrics endpoint
     */
    private setupEndpoints(): void {
        this.app.get(
            '/metrics',
            this.authenticate.bind(this),
            async (req: Request, res: Response) => {
                try {
                    // Get metrics in Prometheus format
                    const metrics = await Metrics.getMetrics()

                    // Set correct content type for Prometheus metrics
                    res.setHeader('Content-Type', 'text/plain')
                    res.send(metrics)

                    this.logger.debug('Metrics requested', {
                        remoteAddress: req.ip,
                        contentLength: metrics.length,
                    })
                } catch (error) {
                    this.logger.error('Error generating metrics', { error })
                    res.status(500).send('Error generating metrics')
                }
            }
        )
    }

    /**
     * Requires the configured bearer token, when there is one.
     */
    private authenticate(req: Request, res: Response, next: NextFunction) {
        if (!this.tokenDigest) {
            next()
            return
        }

        const [scheme, token] = (req.headers.authorization ?? '').split(' ')
        if (
            scheme?.toLowerCase() === 'bearer' &&
            token &&
            timingSafeEqual(digest(token), this.tokenDigest)
        ) {
            next()
            return
        }

        this.logger.warn('Unauthorized metrics request', {
            remoteAddress: req.ip,
        })
        res.status(401)
            .set('WWW-Authenticate', 'Bearer realm="metrics"')
            .send('Unauthorized')
    }
}

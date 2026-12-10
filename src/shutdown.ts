import { Server, ServerResponse } from 'http'
import { AppLogger } from './utils/logger'

export interface ShutdownOptions {
    /** The server to stop. */
    httpServer: Server
    /** How long requests in flight get to finish, in ms. */
    timeoutMs: number
    logger: AppLogger
    /** Closes the MCP handler, aborting the exchanges still in flight. */
    closeApp: () => Promise<void>
    /** Flushes telemetry; must settle within a bounded time. */
    flushTelemetry: () => Promise<void>
    /** Ends the process. */
    exit: (code: number) => void
}

/**
 * Builds the SIGTERM/SIGINT handler of the HTTP server. It stops accepting
 * connections (idle keep-alive ones close at once, the others as soon as
 * their response ends) and lets requests in flight finish, for up to
 * `timeoutMs`. Past that deadline it aborts them:
 * closing their connections and the MCP handler aborts each request's
 * signal, which cancels its calls to Zally and their retries. Then it
 * closes the MCP handler, flushes telemetry and exits, so the process is
 * gone before the orchestrator's SIGKILL (10 s after SIGTERM for
 * `docker stop`).
 *
 * Call it before the server gets requests: it watches every response, to
 * close keep-alive connections once their response ends during shutdown
 * (`server.close()` only closes those idle when it is called).
 * @returns The handler; calls after the first are ignored
 */
export function createShutdown({
    httpServer,
    timeoutMs,
    logger,
    closeApp,
    flushTelemetry,
    exit,
}: ShutdownOptions): (signal: string) => void {
    let started = false
    let deadlinePassed = false
    let exiting = false
    let deadline: NodeJS.Timeout | undefined

    httpServer.on('request', (_req, res: ServerResponse) => {
        if (started && !res.headersSent) {
            // Tell the client not to send more requests on this connection
            res.setHeader('Connection', 'close')
        }
        res.once('finish', () => {
            if (started) {
                // The connection is idle once the response is written
                setImmediate(() => httpServer.closeIdleConnections())
            }
        })
    })

    const finish = (reason: string) => {
        if (exiting) return
        exiting = true
        clearTimeout(deadline)
        logger.info(`Exiting: ${reason}`)
        Promise.allSettled([
            closeApp().catch((error) =>
                logger.error('Error closing MCP handler', { error })
            ),
            flushTelemetry(),
        ]).finally(() => exit(0))
    }

    return (signal: string) => {
        if (started) return
        started = true
        logger.info(
            `Received ${signal}, shutting down: requests in flight have ${timeoutMs} ms to finish`
        )
        deadline = setTimeout(() => {
            deadlinePassed = true
            logger.warn(
                `Shutdown deadline of ${timeoutMs} ms passed: aborting the requests still in flight`
            )
            httpServer.closeAllConnections()
            // The connections emit 'close', which aborts their requests,
            // once their sockets are closed: let that happen (and the
            // cancelled calls be logged and counted) before flushing
            setTimeout(() => finish('shutdown deadline passed'), 0)
        }, timeoutMs)
        // Called once every connection has closed: idle keep-alive
        // connections at once, the others when their request ends.
        httpServer.close(() => {
            if (!deadlinePassed) finish('all requests finished')
        })
    }
}

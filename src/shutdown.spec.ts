import { once } from 'events'
import http, { IncomingMessage, Server, ServerResponse } from 'http'
import { AddressInfo } from 'net'
import { createShutdown } from './shutdown'
import { AppLogger } from './utils/logger'

/** Milliseconds since `start`, rounded. */
const since = (start: number) => Math.round(performance.now() - start)

describe('createShutdown', () => {
    let server: Server
    let url: string
    let agent: http.Agent
    let exited: Promise<number>
    let resolveExitWith: (code: number) => void
    let exit: jest.Mock
    let closeApp: jest.Mock
    let flushTelemetry: jest.Mock
    let logger: jest.Mocked<AppLogger>
    /** Serves the requests the tests send. */
    let handle: (req: IncomingMessage, res: ServerResponse) => void

    beforeEach(async () => {
        handle = (_req, res) => res.end('ok')
        server = http.createServer((req, res) => handle(req, res))
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
        url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        agent = new http.Agent({ keepAlive: true })

        exited = new Promise((resolve) => (resolveExitWith = resolve))
        exit = jest.fn((code: number) => resolveExitWith(code))
        closeApp = jest.fn().mockResolvedValue(undefined)
        flushTelemetry = jest.fn().mockResolvedValue(undefined)
        logger = {
            info: jest.fn(),
            warn: jest.fn(),
            error: jest.fn(),
            debug: jest.fn(),
        } as unknown as jest.Mocked<AppLogger>
    })

    afterEach(async () => {
        agent.destroy()
        server.closeAllConnections()
        await new Promise((resolve) => server.close(resolve))
    })

    const shutdown = (timeoutMs: number) =>
        createShutdown({
            httpServer: server,
            timeoutMs,
            logger,
            closeApp,
            flushTelemetry,
            exit,
        })

    /** Sends a GET over the keep-alive agent; resolves with the body or the error. */
    const get = () =>
        new Promise<string>((resolve) => {
            http.get(url, { agent }, (res) => {
                let body = ''
                res.on('data', (chunk) => (body += chunk))
                res.on('end', () => resolve(body))
                res.on('error', (error) => resolve(`error: ${error.message}`))
            }).on('error', (error) => resolve(`error: ${error.message}`))
        })

    it('exits at once when only idle keep-alive connections are open', async () => {
        const handler = shutdown(5000)
        await expect(get()).resolves.toBe('ok') // leaves an idle connection
        const start = performance.now()

        handler('SIGTERM')

        await expect(exited).resolves.toBe(0)
        expect(since(start)).toBeLessThan(1000)
        expect(closeApp).toHaveBeenCalled()
        expect(flushTelemetry).toHaveBeenCalled()
        expect(logger.warn).not.toHaveBeenCalled()
    })

    it('lets a request in flight finish before the deadline, then exits', async () => {
        handle = (_req, res) => setTimeout(() => res.end('done'), 300)
        const handler = shutdown(5000)
        const response = get()
        await new Promise((resolve) => setTimeout(resolve, 50))
        const start = performance.now()

        handler('SIGTERM')

        await expect(response).resolves.toBe('done')
        await expect(exited).resolves.toBe(0)
        expect(since(start)).toBeGreaterThanOrEqual(200)
        expect(since(start)).toBeLessThan(2000)
        expect(logger.warn).not.toHaveBeenCalled()
    })

    it('aborts the requests still in flight at the deadline, then exits', async () => {
        // Like the MCP handler: the request's work stops when its
        // connection closes
        const events: string[] = []
        handle = (_req, res) => res.on('close', () => events.push('aborted'))
        exit.mockImplementation((code: number) => {
            events.push('exit')
            resolveExitWith(code)
        })
        const handler = shutdown(300)
        const response = get()
        await new Promise((resolve) => setTimeout(resolve, 50))
        const start = performance.now()

        handler('SIGTERM')

        await expect(exited).resolves.toBe(0)
        expect(since(start)).toBeGreaterThanOrEqual(250)
        expect(since(start)).toBeLessThan(2000)
        await expect(response).resolves.toMatch(/^error: /)
        // Aborted (and so logged and counted) before telemetry is flushed
        expect(events).toEqual(['aborted', 'exit'])
        expect(logger.warn).toHaveBeenCalledWith(
            'Shutdown deadline of 300 ms passed: aborting the requests still in flight'
        )
        expect(closeApp).toHaveBeenCalledTimes(1)
        expect(flushTelemetry).toHaveBeenCalledTimes(1)
    })

    it('exits even when closing the MCP handler fails', async () => {
        closeApp.mockRejectedValue(new Error('boom'))

        shutdown(5000)('SIGTERM')

        await expect(exited).resolves.toBe(0)
        expect(logger.error).toHaveBeenCalledWith('Error closing MCP handler', {
            error: new Error('boom'),
        })
    })

    it('handles only the first signal', async () => {
        const handler = shutdown(5000)

        handler('SIGTERM')
        handler('SIGINT')
        await exited

        expect(exit).toHaveBeenCalledTimes(1)
        expect(logger.info).toHaveBeenCalledWith(
            expect.stringMatching(/^Received SIGTERM/)
        )
        expect(logger.info).not.toHaveBeenCalledWith(
            expect.stringMatching(/^Received SIGINT/)
        )
    })
})

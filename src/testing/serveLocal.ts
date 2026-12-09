import { createServer, RequestListener, Server } from 'http'
import { AddressInfo } from 'net'

/*
 * supertest's `request(app)` listens on `::` and then connects to
 * 127.0.0.1. On macOS the port it gets may already be bound on 127.0.0.1 by
 * another process (Docker, editors, ...), and the request then reaches that
 * process instead. Serving on 127.0.0.1 explicitly rules that out.
 */

const servers = new Map<RequestListener, { server: Server; url: string }>()

/**
 * Serves `app` on 127.0.0.1 (once per app) and returns its base URL, for
 * supertest's `request(url)`.
 */
export async function serveLocal(app: RequestListener): Promise<string> {
    const known = servers.get(app)
    if (known) {
        return known.url
    }

    const server = createServer(app)
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => resolve())
    })
    const { port } = server.address() as AddressInfo
    const url = `http://127.0.0.1:${port}`
    servers.set(app, { server, url })
    return url
}

/** Closes the servers opened by {@link serveLocal}. Call it in afterEach. */
export async function closeLocalServers(): Promise<void> {
    const open = [...servers.values()]
    servers.clear()
    await Promise.all(
        open.map(
            ({ server }) =>
                new Promise<void>((resolve) => {
                    server.closeAllConnections()
                    server.close(() => resolve())
                })
        )
    )
}

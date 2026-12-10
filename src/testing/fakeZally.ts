import { once } from 'events'
import { createServer, IncomingHttpHeaders, Server } from 'http'
import { AddressInfo } from 'net'

export interface FakeZally {
    url: string
    /** Path and headers of every request received, in order. */
    requests: { path: string; headers: IncomingHttpHeaders }[]
    close(): Promise<void>
}

/**
 * Minimal Zally on 127.0.0.1, for end-to-end tests: two rules (129, 134)
 * and one violation for any specification.
 */
export async function startFakeZally(): Promise<FakeZally> {
    const requests: FakeZally['requests'] = []
    const server: Server = createServer((req, res) => {
        requests.push({ path: req.url ?? '', headers: req.headers })
        res.setHeader('content-type', 'application/json')
        if (req.url?.startsWith('/supported-rules')) {
            res.end(
                JSON.stringify({
                    rules: [
                        {
                            code: '129',
                            title: 'Kebab-case',
                            type: 'MUST',
                            url: 'https://z/129',
                            is_active: true,
                        },
                        {
                            code: '134',
                            title: 'Plurals',
                            type: 'SHOULD',
                            url: 'https://z/134',
                            is_active: true,
                        },
                    ],
                })
            )
            return
        }
        if (req.url === '/api-violations') {
            res.end(
                JSON.stringify({
                    violations: [
                        {
                            title: 'Kebab-case',
                            description: 'd',
                            violation_type: 'MUST',
                            rule_link: 'https://z/129',
                            paths: ['/a'],
                        },
                    ],
                })
            )
            return
        }
        res.statusCode = 404
        res.end('{}')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address() as AddressInfo

    return {
        url: `http://127.0.0.1:${port}`,
        requests,
        close: async () => {
            server.closeAllConnections()
            await new Promise((resolve) => server.close(resolve))
        },
    }
}

import request, { Response } from 'supertest'
import { compileErrors, validate } from '@readme/openapi-parser'
import { App, AppConfig, createApp } from '../app'
import { LinterResult } from '../models/apiLinter'
import { ApiLinterRepository } from '../repositories/apiLinterRepository'
import { ApiLinterService } from '../services/apiLinterService'
import { McpService } from '../services/mcpService'
import { closeLocalServers, serveLocal } from '../testing/serveLocal'
import { InvalidSpecificationError } from '../utils/errors'
import { AppLogger } from '../utils/logger'
import {
    createOpenApiDocument,
    MCP_PROTOCOL_VERSION,
    OPENAPI_DOCUMENT_PATH,
} from './openapi'

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

const doc = createOpenApiDocument() as Json
const mcpPost = doc.paths['/mcp'].post
const requestExamples: Record<string, { value: Json }> =
    mcpPost.requestBody.content['application/json'].examples

const ACCEPT = 'application/json, text/event-stream'

const baseConfig: AppConfig = {
    allowedOrigins: ['https://allowed.example.com'],
    allowedHosts: ['localhost', '127.0.0.1'],
    trustProxy: false,
    maxRequestBodySize: 4 * 1024 * 1024,
    rateLimit: { windowMs: 60_000, max: 100 },
    metrics: {},
}

const logger = {
    error: jest.fn(),
    warn: jest.fn(),
    info: jest.fn(),
    http: jest.fn(),
    debug: jest.fn(),
} as unknown as AppLogger

/** What Zally answers for any specification that starts with `openapi`. */
const zallyResult = {
    external_id: 'test',
    message: '',
    violations: [
        {
            title: 'Provide API Identifier',
            description: 'API Identifier should be provided',
            violation_type: 'MUST',
            rule_link: 'https://zalando.github.io/restful-api-guidelines/#215',
            paths: ['/info/x-api-id'],
        },
    ],
    violations_count: new Map([['MUST', 1]]),
} as unknown as LinterResult

let current: App | undefined

/** Serves the real app, MCP service included; only Zally is faked. */
async function serve(overrides: Partial<AppConfig> = {}): Promise<string> {
    const repository = {
        validateSpecification: async (spec: string) => {
            if (!spec.startsWith('openapi')) {
                throw new InvalidSpecificationError('syntax', 500, 1, 5)
            }
            return zallyResult
        },
        getRules: async () => [],
    } as unknown as ApiLinterRepository
    const mcpService = new McpService(
        new ApiLinterService(repository, logger),
        logger
    )
    current = createApp({
        config: { ...baseConfig, ...overrides },
        logger,
        healthCheckService: { getHealth: jest.fn() },
        mcpServerFactory: () => mcpService.createServer(),
    })
    return serveLocal(current.app)
}

/** POSTs a JSON-RPC message with the headers its protocol revision needs. */
function post(url: string, message: Json) {
    let req = request(url)
        .post('/mcp')
        .set('Accept', ACCEPT)
        .set('Content-Type', 'application/json')
    if (message.params?._meta) {
        req = req
            .set('MCP-Protocol-Version', MCP_PROTOCOL_VERSION)
            .set('Mcp-Method', message.method)
        const name = message.params.name ?? message.params.uri
        if (name) req = req.set('Mcp-Name', name)
    }
    return req.send(message)
}

/** A request example from the document, with changes. */
const exampleRequest = (name: string, change: (body: Json) => void = () => {}) => {
    const body = structuredClone(requestExamples[name].value)
    change(body)
    return body
}

/** Hides what changes on every call: log references and timestamps. */
const stable = (json: string) =>
    json
        .replace(/reference: [0-9a-f-]{36}/g, 'reference: <id>')
        .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, '<timestamp>')

/** The response body, without the server info that rides in `_meta`. */
function comparable(res: Response): unknown {
    const body = structuredClone(res.body)
    delete body?.result?._meta
    return JSON.parse(stable(JSON.stringify(body)))
}

interface Trigger {
    config?: Partial<AppConfig>
    send: (url: string, method: string) => Promise<Response>
    /** The example as this test's configuration changes it. */
    expected?: (example: string) => string
}

/** How to make the server give each response example of the document. */
const triggers: Record<string, Trigger> = {
    toolResult: { send: (url) => post(url, exampleRequest('callTool')) },
    toolError: {
        send: (url) =>
            post(
                url,
                exampleRequest('callTool', (body) => {
                    body.params.arguments.spec = 'a: b: c'
                })
            ),
    },
    invalidParams: {
        send: (url) =>
            post(
                url,
                exampleRequest('callTool', (body) => {
                    body.params.name = 'nope'
                })
            ),
    },
    methodNotFound: {
        send: (url) =>
            post(
                url,
                exampleRequest('discover', (body) => {
                    body.method = 'nope/x'
                })
            ),
    },
    parseError: {
        send: (url) =>
            request(url)
                .post('/mcp')
                .set('Accept', ACCEPT)
                .set('Content-Type', 'application/json')
                .send('{bad'),
    },
    headerMismatch: {
        send: (url) =>
            post(
                url,
                exampleRequest('discover', (body) => {
                    body.method = 'tools/list'
                })
            ).set('Mcp-Method', 'ping'),
    },
    invalidHost: {
        send: (url) =>
            post(url, exampleRequest('initialize')).set('Host', 'evil.example'),
    },
    invalidOrigin: {
        send: (url) =>
            post(url, exampleRequest('initialize')).set(
                'Origin',
                'https://evil.example'
            ),
    },
    notAcceptable: {
        send: (url) =>
            post(url, exampleRequest('initialize')).set(
                'Accept',
                'application/json'
            ),
    },
    payloadTooLarge: {
        // The server answers as soon as the limit is passed and drops the
        // rest of the body: a small limit lets the whole body go out first.
        config: { maxRequestBodySize: 1024 },
        send: (url) =>
            request(url)
                .post('/mcp')
                .set('Accept', ACCEPT)
                .set('Content-Type', 'application/json')
                .send('a'.repeat(1025)),
        expected: (example) =>
            example.replace(String(baseConfig.maxRequestBodySize), '1024'),
    },
    unsupportedMediaType: {
        send: (url) =>
            request(url)
                .post('/mcp')
                .set('Accept', ACCEPT)
                .set('Content-Type', 'text/plain')
                .send('x'),
    },
    tooManyRequests: {
        config: { rateLimit: { windowMs: 60_000, max: 1 } },
        send: async (url) => {
            await post(url, exampleRequest('notification'))
            return post(url, exampleRequest('notification'))
        },
    },
    methodNotAllowed: {
        send: (url, method) =>
            method === 'get'
                ? request(url).get('/mcp').set('Accept', ACCEPT)
                : request(url).delete('/mcp'),
    },
}

/** Every named response example of the document. */
const responseExamples = Object.entries(doc.paths as Json).flatMap(
    ([path, operations]) =>
        Object.entries(operations as Json).flatMap(([method, operation]) =>
            Object.entries(operation.responses as Json).flatMap(
                ([status, response]) =>
                    Object.entries(
                        (response.content?.['application/json']?.examples ??
                            {}) as Json
                    ).map(([name, example]) => ({
                        path,
                        method,
                        status: Number(status),
                        name,
                        value: example.value,
                    }))
            )
        )
)

describe('OpenAPI document', () => {
    afterEach(async () => {
        await current?.close()
        current = undefined
        await closeLocalServers()
    })

    it('is a valid OpenAPI 3.0 document', async () => {
        const result = await validate(structuredClone(doc) as never)

        expect(result.valid ? '' : compileErrors(result)).toBe('')
        expect(doc.openapi).toMatch(/^3\.0\./)
    })

    it('documents every route of the app, with its methods', async () => {
        await serve()
        const routes = (
            current!.app as unknown as {
                router: { stack: { route?: Json }[] }
            }
        ).router.stack
            .filter((layer) => layer.route)
            .map((layer) => layer.route!)

        expect(routes.map((route) => route.path).sort()).toEqual(
            Object.keys(doc.paths).sort()
        )
        for (const route of routes) {
            const documented = Object.keys(doc.paths[route.path]).sort()
            const served = Object.keys(route.methods)
            // /mcp takes every method (app.all) and answers 405 to the
            // ones it does not support
            if (route.path !== '/mcp') {
                expect({ path: route.path, methods: served.sort() }).toEqual({
                    path: route.path,
                    methods: documented,
                })
            } else {
                expect(served).toEqual(expect.arrayContaining(documented))
            }
        }
    })

    it(`is served at ${OPENAPI_DOCUMENT_PATH}, also to hosts outside ALLOWED_HOSTS`, async () => {
        const res = await request(await serve())
            .get(OPENAPI_DOCUMENT_PATH)
            .set('Host', '10.1.2.3:3000')

        expect(res.status).toBe(200)
        expect(res.headers['content-type']).toMatch(/^application\/json/)
        expect(res.body).toEqual(JSON.parse(JSON.stringify(doc)))
    })

    describe('request examples', () => {
        it.each([
            ['callTool', 200],
            ['discover', 200],
            ['initialize', 200],
            ['notification', 202],
        ])('%s is answered with %d', async (name, status) => {
            const res = await post(await serve(), exampleRequest(name))

            expect(res.status).toBe(status)
            expect(Object.keys(mcpPost.responses)).toContain(String(status))
        })

        it('covers every request example', () => {
            expect(Object.keys(requestExamples).sort()).toEqual(
                ['callTool', 'discover', 'initialize', 'notification'].sort()
            )
        })
    })

    describe('response examples are what the server answers', () => {
        it('has a way to produce every example', () => {
            const names = [...new Set(responseExamples.map((e) => e.name))]

            expect(names.sort()).toEqual(Object.keys(triggers).sort())
        })

        it.each(responseExamples)(
            '$method $path $status $name',
            async ({ method, status, name, value }) => {
                const trigger = triggers[name]
                const res = await trigger.send(
                    await serve(trigger.config),
                    method
                )

                expect(res.status).toBe(status)
                const example = stable(JSON.stringify(value))
                expect(comparable(res)).toEqual(
                    JSON.parse(trigger.expected?.(example) ?? example)
                )
            }
        )
    })
})

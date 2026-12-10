import { ApiLinterService } from './apiLinterService'
import { ApiLinterRepository } from '../repositories/apiLinterRepository'
import { AppLogger } from '../utils/logger'
import { Rule } from '../models/apiLinter'
import {
    ApiLinterServerNetworkError,
    InvalidSpecificationError,
    RequestCancelledError,
} from '../utils/errors'

const rule = (code: string): Rule => ({
    code,
    title: `Rule ${code}`,
    type: 'MUST',
    url: `https://rules/${code}`,
    isActive: true,
})

describe('ApiLinterService.getCachedLintingRules', () => {
    let getRules: jest.Mock
    let now: number

    const service = (rulesCacheTtlMs?: number) =>
        new ApiLinterService(
            { getRules } as unknown as ApiLinterRepository,
            {
                info: jest.fn(),
                debug: jest.fn(),
                error: jest.fn(),
            } as unknown as AppLogger,
            { rulesCacheTtlMs }
        )

    beforeEach(() => {
        now = 1_000_000
        jest.spyOn(Date, 'now').mockImplementation(() => now)
        getRules = jest.fn().mockResolvedValue([rule('101')])
    })

    afterEach(() => jest.restoreAllMocks())

    it('asks Zally once while the cache is fresh', async () => {
        const linter = service(60_000)

        await linter.getCachedLintingRules()
        now += 59_999
        const rules = await linter.getCachedLintingRules()

        expect(rules).toEqual([rule('101')])
        expect(getRules).toHaveBeenCalledTimes(1)
    })

    it('asks again once the cache expires', async () => {
        const linter = service(60_000)

        await linter.getCachedLintingRules()
        getRules.mockResolvedValue([rule('102')])
        now += 60_000

        await expect(linter.getCachedLintingRules()).resolves.toEqual([
            rule('102'),
        ])
        expect(getRules).toHaveBeenCalledTimes(2)
    })

    it('shares one upstream request between concurrent callers', async () => {
        const linter = service(60_000)

        await Promise.all([
            linter.getCachedLintingRules(),
            linter.getCachedLintingRules(),
            linter.getCachedLintingRules(),
        ])

        expect(getRules).toHaveBeenCalledTimes(1)
    })

    it('does not cache failures', async () => {
        const linter = service(60_000)
        getRules.mockRejectedValueOnce(new Error('Zally down'))

        await expect(linter.getCachedLintingRules()).rejects.toThrow(
            'Zally down'
        )
        await expect(linter.getCachedLintingRules()).resolves.toEqual([
            rule('101'),
        ])
        expect(getRules).toHaveBeenCalledTimes(2)
    })

    it('does not cache with a TTL of 0 (the default)', async () => {
        const linter = service()

        await linter.getCachedLintingRules()
        await linter.getCachedLintingRules()

        expect(linter.rulesCacheTtlMs).toBe(0)
        expect(getRules).toHaveBeenCalledTimes(2)
    })

    describe('cancellation', () => {
        /** getRules answers when `answer` is called; `signals` are its signals. */
        let answer: (rules: Rule[]) => void
        let signals: AbortSignal[]

        beforeEach(() => {
            signals = []
            getRules.mockImplementation(
                (_isActive: boolean, signal: AbortSignal) => {
                    signals.push(signal)
                    return new Promise<Rule[]>((resolve, reject) => {
                        answer = resolve
                        signal.addEventListener('abort', () =>
                            reject(new RequestCancelledError('cancelled'))
                        )
                    })
                }
            )
        })

        it('lets a caller give up while the others keep waiting', async () => {
            const linter = service(60_000)
            const leaving = new AbortController()

            const gaveUp = linter.getCachedLintingRules(leaving.signal)
            const waits = linter.getCachedLintingRules()
            leaving.abort()

            await expect(gaveUp).rejects.toBeInstanceOf(RequestCancelledError)
            expect(signals[0].aborted).toBe(false)
            answer([rule('101')])
            await expect(waits).resolves.toEqual([rule('101')])
            expect(getRules).toHaveBeenCalledTimes(1)
        })

        it('cancels the shared request once every caller gave up', async () => {
            const linter = service(60_000)
            const first = new AbortController()
            const second = new AbortController()

            const calls = [
                linter.getCachedLintingRules(first.signal),
                linter.getCachedLintingRules(second.signal),
            ]
            first.abort()
            expect(signals[0].aborted).toBe(false)
            second.abort()

            for (const call of calls) {
                await expect(call).rejects.toBeInstanceOf(RequestCancelledError)
            }
            expect(signals[0].aborted).toBe(true)

            // The next caller starts a new request instead of joining it
            const next = linter.getCachedLintingRules()
            expect(getRules).toHaveBeenCalledTimes(2)
            answer([rule('102')])
            await expect(next).resolves.toEqual([rule('102')])
        })

        it('does not ask Zally for a caller that already gave up', async () => {
            await expect(
                service(60_000).getCachedLintingRules(AbortSignal.abort())
            ).rejects.toBeInstanceOf(RequestCancelledError)
            expect(getRules).not.toHaveBeenCalled()
        })
    })

    it('leaves getLintingRules uncached', async () => {
        const linter = service(60_000)

        await linter.getCachedLintingRules()
        await linter.getLintingRules()

        expect(getRules).toHaveBeenCalledTimes(2)
    })
})

describe('ApiLinterService validation errors', () => {
    const logger = {
        info: jest.fn(),
        debug: jest.fn(),
        error: jest.fn(),
    }
    const validateSpecification = jest.fn()
    const service = new ApiLinterService(
        { validateSpecification } as unknown as ApiLinterRepository,
        logger as unknown as AppLogger
    )

    beforeEach(() => jest.clearAllMocks())

    it('does not log an invalid specification as an error', async () => {
        const invalid = new InvalidSpecificationError('syntax', 500, 1, 5)
        validateSpecification.mockRejectedValue(invalid)

        await expect(service.validateSpecification('a: b: c')).rejects.toBe(
            invalid
        )
        expect(logger.error).not.toHaveBeenCalled()
    })

    it('leaves the error log line of a failure to the MCP layer', async () => {
        validateSpecification.mockRejectedValue(
            new ApiLinterServerNetworkError('ECONNREFUSED')
        )

        await expect(
            service.validateSpecification('openapi: 3.0.0')
        ).rejects.toThrow('ECONNREFUSED')
        expect(logger.error).not.toHaveBeenCalled()
        expect(logger.debug).toHaveBeenCalledWith(
            'Error validating API specification',
            { error: 'ECONNREFUSED' }
        )
    })

    it('passes the caller signal to the repository', async () => {
        validateSpecification.mockResolvedValue({ violations: [] })
        const { signal } = new AbortController()

        await service.validateSpecification('{}', signal).catch(() => {})
        await service
            .validateSpecificationIgnoringRules('{}', ['129'], signal)
            .catch(() => {})

        expect(validateSpecification.mock.calls).toEqual([
            ['{}', undefined, signal],
            ['{}', ['129'], signal],
        ])
    })
})

describe('ApiLinterService.checkAvailability', () => {
    it('asks the repository with the given timeout', async () => {
        const checkAvailability = jest.fn().mockResolvedValue(undefined)
        const linter = new ApiLinterService(
            { checkAvailability } as unknown as ApiLinterRepository,
            { debug: jest.fn() } as unknown as AppLogger
        )

        await linter.checkAvailability(1500)

        expect(checkAvailability).toHaveBeenCalledWith(1500)
    })
})

import { RetryManager } from './retry'

jest.mock('../utils/logger', () => {
    const logger = {
        error: jest.fn(),
        warn: jest.fn(),
        info: jest.fn(),
        debug: jest.fn(),
    }
    return { getLogger: () => logger }
})

const fast = { initialDelayMs: 1, maxDelayMs: 1, jitter: false }

describe('RetryManager', () => {
    it('retries until the operation succeeds', async () => {
        const fn = jest
            .fn()
            .mockRejectedValueOnce(new Error('one'))
            .mockRejectedValueOnce(new Error('two'))
            .mockResolvedValue('ok')

        await expect(
            new RetryManager({ ...fast, maxRetries: 3 }).executeWithRetry(fn)
        ).resolves.toBe('ok')
        expect(fn).toHaveBeenCalledTimes(3)
    })

    it('gives up after maxRetries, with the last error', async () => {
        const fn = jest
            .fn()
            .mockRejectedValueOnce(new Error('first'))
            .mockRejectedValue(new Error('last'))

        await expect(
            new RetryManager({ ...fast, maxRetries: 2 }).executeWithRetry(fn)
        ).rejects.toThrow('last')
        expect(fn).toHaveBeenCalledTimes(3)
    })

    it('rethrows at once the errors shouldRetry rejects', async () => {
        const permanent = new Error('bad request')
        const fn = jest.fn().mockRejectedValue(permanent)
        const shouldRetry = jest.fn().mockReturnValue(false)

        await expect(
            new RetryManager({
                ...fast,
                maxRetries: 3,
                shouldRetry,
            }).executeWithRetry(fn)
        ).rejects.toBe(permanent)
        expect(fn).toHaveBeenCalledTimes(1)
        expect(shouldRetry).toHaveBeenCalledWith(permanent)
    })

    describe('once the signal aborts', () => {
        afterEach(() => jest.useRealTimers())

        it('makes no attempt for a caller that already gave up', async () => {
            const fn = jest.fn().mockResolvedValue('ok')
            const reason = new Error('gone')

            await expect(
                new RetryManager(fast).executeWithRetry(
                    fn,
                    'op',
                    AbortSignal.abort(reason)
                )
            ).rejects.toBe(reason)
            expect(fn).not.toHaveBeenCalled()
        })

        it('does not retry an attempt that failed after the abort', async () => {
            const caller = new AbortController()
            const fn = jest.fn().mockImplementation(async () => {
                caller.abort()
                throw new Error('canceled')
            })

            await expect(
                new RetryManager({ ...fast, maxRetries: 3 }).executeWithRetry(
                    fn,
                    'op',
                    caller.signal
                )
            ).rejects.toThrow('canceled')
            expect(fn).toHaveBeenCalledTimes(1)
        })

        it('ends the backoff wait at once, without another attempt', async () => {
            jest.useFakeTimers()
            const caller = new AbortController()
            const fn = jest.fn().mockRejectedValue(new Error('503'))
            const retry = new RetryManager({
                maxRetries: 3,
                initialDelayMs: 60_000,
                maxDelayMs: 60_000,
                jitter: false,
            })

            const call = retry
                .executeWithRetry(fn, 'op', caller.signal)
                .catch((error: unknown) => error)
            await jest.advanceTimersByTimeAsync(1000) // waiting for the retry
            expect(fn).toHaveBeenCalledTimes(1)
            const reason = new Error('client disconnected')
            caller.abort(reason)

            await expect(call).resolves.toBe(reason)
            expect(jest.getTimerCount()).toBe(0)
            await jest.advanceTimersByTimeAsync(300_000)
            expect(fn).toHaveBeenCalledTimes(1)
        })
    })
})

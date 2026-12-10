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
})

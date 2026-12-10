import { CircuitBreaker, CircuitBreakerState } from './circuitBreaker'

jest.mock('../utils/logger', () => {
    const logger = {
        error: jest.fn(),
        warn: jest.fn(),
        info: jest.fn(),
        debug: jest.fn(),
    }
    return { getLogger: () => logger }
})

const fail = () => Promise.reject(new Error('down'))
const succeed = () => Promise.resolve('ok')

describe('CircuitBreaker', () => {
    beforeEach(() => jest.useFakeTimers())
    afterEach(() => jest.useRealTimers())

    const run = (breaker: CircuitBreaker, fn: () => Promise<unknown>) =>
        breaker.execute(fn).catch((error: Error) => error)

    it('opens after failureThreshold consecutive failures and then fails fast', async () => {
        const breaker = new CircuitBreaker({
            failureThreshold: 2,
            resetTimeout: 1000,
        })
        await run(breaker, fail)
        expect(breaker.getState()).toBe(CircuitBreakerState.CLOSED)
        await run(breaker, fail)
        expect(breaker.getState()).toBe(CircuitBreakerState.OPEN)

        const fn = jest.fn(succeed)
        await expect(breaker.execute(fn)).rejects.toThrow('is open')
        expect(fn).not.toHaveBeenCalled()
    })

    it('counts only consecutive failures: a success starts the count again', async () => {
        const breaker = new CircuitBreaker({
            failureThreshold: 2,
            resetTimeout: 1000,
        })
        for (let i = 0; i < 5; i++) {
            await run(breaker, fail)
            await run(breaker, succeed)
        }

        expect(breaker.getState()).toBe(CircuitBreakerState.CLOSED)
        expect(breaker.getFailureCount()).toBe(0)
    })

    it('lets errors isFailure rejects through without counting them', async () => {
        const rejected = new Error('400 bad spec')
        const breaker = new CircuitBreaker({
            failureThreshold: 2,
            resetTimeout: 1000,
            isFailure: (error) => error !== rejected,
        })
        await run(breaker, fail)

        for (let i = 0; i < 5; i++) {
            await expect(
                breaker.execute(() => Promise.reject(rejected))
            ).rejects.toBe(rejected)
        }

        expect(breaker.getState()).toBe(CircuitBreakerState.CLOSED)
        expect(breaker.getFailureCount()).toBe(0)
    })

    it('reports every state change to onStateChange', async () => {
        const onStateChange = jest.fn()
        const breaker = new CircuitBreaker({
            failureThreshold: 1,
            resetTimeout: 1000,
            onStateChange,
        })
        await run(breaker, succeed)
        expect(onStateChange).not.toHaveBeenCalled()

        await run(breaker, fail)
        jest.advanceTimersByTime(1000)
        await run(breaker, succeed)

        expect(onStateChange.mock.calls).toEqual([
            [CircuitBreakerState.OPEN],
            [CircuitBreakerState.HALF_OPEN],
            [CircuitBreakerState.CLOSED],
        ])
    })

    it('half-opens after resetTimeout: a success closes it, a failure reopens it', async () => {
        const breaker = new CircuitBreaker({
            failureThreshold: 1,
            resetTimeout: 1000,
        })
        await run(breaker, fail)
        jest.advanceTimersByTime(1000)
        expect(breaker.getState()).toBe(CircuitBreakerState.HALF_OPEN)

        await run(breaker, fail)
        expect(breaker.getState()).toBe(CircuitBreakerState.OPEN)

        jest.advanceTimersByTime(1000)
        await run(breaker, succeed)
        expect(breaker.getState()).toBe(CircuitBreakerState.CLOSED)
    })

    it('closes a half-open circuit when the service answers with a rejected request', async () => {
        const rejected = new Error('400 bad spec')
        const breaker = new CircuitBreaker({
            failureThreshold: 1,
            resetTimeout: 1000,
            isFailure: (error) => error !== rejected,
        })
        await run(breaker, fail)
        jest.advanceTimersByTime(1000)

        await run(breaker, () => Promise.reject(rejected))

        expect(breaker.getState()).toBe(CircuitBreakerState.CLOSED)
    })
})

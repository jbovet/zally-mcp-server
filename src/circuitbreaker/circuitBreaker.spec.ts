import {
    CircuitBreaker,
    CircuitBreakerState,
    CircuitOpenError,
} from './circuitBreaker'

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

/** A call that ends when the test says so. */
function deferred() {
    let resolve!: (value: string) => void
    let reject!: (error: Error) => void
    const promise = new Promise<string>((res, rej) => {
        resolve = res
        reject = rej
    })
    return { promise, resolve, reject }
}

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

    it('throws CircuitOpenError while open', async () => {
        const breaker = new CircuitBreaker({
            failureThreshold: 1,
            resetTimeout: 1000,
            name: 'zally',
        })
        await run(breaker, fail)

        const error = await run(breaker, succeed)

        expect(error).toBeInstanceOf(CircuitOpenError)
        expect(error).toMatchObject({
            name: 'CircuitOpenError',
            message: 'Circuit breaker [zally] is open',
        })
    })

    describe('half-open', () => {
        /**
         * Opens the circuit, lets the reset timeout pass, then starts 20
         * concurrent calls whose function waits for `trial`.
         */
        async function concurrentCallsWhenHalfOpen(
            breaker: CircuitBreaker,
            timerDriven: boolean
        ) {
            await run(breaker, fail)
            if (timerDriven) {
                // The timer moves the state to HALF_OPEN
                jest.advanceTimersByTime(1000)
                expect(breaker.getState()).toBe(CircuitBreakerState.HALF_OPEN)
            } else {
                // The first call after the timeout moves it
                jest.setSystemTime(Date.now() + 1000)
                expect(breaker.getState()).toBe(CircuitBreakerState.OPEN)
            }
            const trial = deferred()
            const fn = jest.fn(() => trial.promise)
            const calls = Array.from({ length: 20 }, () => run(breaker, fn))
            return { trial, fn, calls }
        }

        it.each([
            ['the first call after the reset timeout', false],
            ['the timer', true],
        ])(
            'lets one trial call through when half-opened by %s; the others fail fast',
            async (_, timerDriven) => {
                const breaker = new CircuitBreaker({
                    failureThreshold: 1,
                    resetTimeout: 1000,
                })
                const { trial, fn, calls } = await concurrentCallsWhenHalfOpen(
                    breaker,
                    timerDriven
                )

                expect(fn).toHaveBeenCalledTimes(1)
                trial.resolve('ok')
                const results = await Promise.all(calls)

                expect(results[0]).toBe('ok')
                for (const result of results.slice(1)) {
                    expect(result).toBeInstanceOf(CircuitOpenError)
                }
                expect(breaker.getState()).toBe(CircuitBreakerState.CLOSED)

                // Closed: every call goes through again
                const after = jest.fn(succeed)
                await Promise.all([run(breaker, after), run(breaker, after)])
                expect(after).toHaveBeenCalledTimes(2)
            }
        )

        it('reopens when the trial fails, and fails the others fast meanwhile', async () => {
            const breaker = new CircuitBreaker({
                failureThreshold: 1,
                resetTimeout: 1000,
            })
            const { trial, fn, calls } = await concurrentCallsWhenHalfOpen(
                breaker,
                true
            )

            trial.reject(new Error('still down'))
            const results = await Promise.all(calls)

            expect(fn).toHaveBeenCalledTimes(1)
            expect(
                results.filter((r) => r instanceof CircuitOpenError)
            ).toHaveLength(19)
            expect(breaker.getState()).toBe(CircuitBreakerState.OPEN)
            await expect(breaker.execute(succeed)).rejects.toBeInstanceOf(
                CircuitOpenError
            )
        })

        it('lets the next call be the trial when the trial is cancelled', async () => {
            const breaker = new CircuitBreaker({
                failureThreshold: 1,
                resetTimeout: 1000,
            })
            await run(breaker, fail)
            jest.advanceTimersByTime(1000)

            const caller = new AbortController()
            const trial = deferred()
            const cancelled = breaker
                .execute(() => trial.promise, 'op', caller.signal)
                .catch((error: Error) => error)
            await expect(breaker.execute(succeed)).rejects.toBeInstanceOf(
                CircuitOpenError
            )
            caller.abort()
            trial.reject(new Error('aborted'))
            await cancelled

            // Neither closed nor reopened, and the trial slot is free
            expect(breaker.getState()).toBe(CircuitBreakerState.HALF_OPEN)
            await expect(breaker.execute(succeed)).resolves.toBe('ok')
            expect(breaker.getState()).toBe(CircuitBreakerState.CLOSED)
        })

        it('does not let a trial from an earlier half-open period hold back the next one', async () => {
            const breaker = new CircuitBreaker({
                failureThreshold: 2,
                resetTimeout: 1000,
            })
            // A slow call starts while closed, then two failures open it
            const startedClosed = deferred()
            const slow = run(breaker, () => startedClosed.promise)
            await run(breaker, fail)
            await run(breaker, fail)
            jest.advanceTimersByTime(1000)
            const slowTrial = deferred()
            const trial = run(breaker, () => slowTrial.promise)

            // The slow call fails while half-open: the circuit reopens
            // with the trial still in flight
            startedClosed.reject(new Error('down'))
            await slow
            expect(breaker.getState()).toBe(CircuitBreakerState.OPEN)
            jest.advanceTimersByTime(1000)

            // The new half-open period gets its own trial
            const next = jest.fn(succeed)
            await run(breaker, next)
            expect(next).toHaveBeenCalledTimes(1)
            expect(breaker.getState()).toBe(CircuitBreakerState.CLOSED)
            slowTrial.resolve('late')
            await trial
        })
    })

    describe('cancelled calls', () => {
        it('do not count as failures', async () => {
            const breaker = new CircuitBreaker({
                failureThreshold: 2,
                resetTimeout: 1000,
            })
            for (let i = 0; i < 5; i++) {
                const caller = new AbortController()
                const call = deferred()
                const result = breaker
                    .execute(() => call.promise, 'op', caller.signal)
                    .catch((error: Error) => error)
                caller.abort()
                call.reject(new Error('socket hang up'))
                await result
            }

            expect(breaker.getState()).toBe(CircuitBreakerState.CLOSED)
            expect(breaker.getFailureCount()).toBe(0)
        })

        it('do not start when the caller already gave up', async () => {
            const breaker = new CircuitBreaker()
            const fn = jest.fn(succeed)

            await expect(
                breaker.execute(fn, 'op', AbortSignal.abort())
            ).rejects.toThrow()
            expect(fn).not.toHaveBeenCalled()
        })
    })
})

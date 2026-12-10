import { getLogger } from '../utils/logger'

/**
 * States for the Circuit Breaker
 */
export enum CircuitBreakerState {
    CLOSED = 'CLOSED', // Normal operation - requests allowed
    OPEN = 'OPEN', // Failing - requests blocked
    HALF_OPEN = 'HALF_OPEN', // Trial - testing if service has recovered
}

/**
 * Configuration options for CircuitBreaker
 */
export interface CircuitBreakerOptions {
    // How many consecutive failures open the circuit
    failureThreshold: number
    // How long to wait (milliseconds) before allowing a trial request
    resetTimeout: number
    // Optional name for logging
    name?: string
    /**
     * Whether an error is a failure of the protected service. Errors for
     * which it returns false (e.g. the service rejecting a bad request) pass
     * through and count as the service answering. Default: every error.
     */
    isFailure?: (error: unknown) => boolean
    /** Called with the new state whenever the circuit changes state. */
    onStateChange?: (state: CircuitBreakerState) => void
}

/**
 * Thrown by {@link CircuitBreaker.execute} instead of calling the service
 * while the circuit is open, or half-open with its one trial call already
 * in flight.
 */
export class CircuitOpenError extends Error {
    constructor(name: string) {
        super(`Circuit breaker [${name}] is open`)
        this.name = 'CircuitOpenError'
    }
}

const DEFAULT_OPTIONS: CircuitBreakerOptions = {
    failureThreshold: 5,
    resetTimeout: 30000, // 30 seconds
    name: 'default',
}

/**
 * Implements the circuit breaker pattern for handling transient service failures
 * and preventing cascading failures when a service is unhealthy.
 */
export class CircuitBreaker {
    private state: CircuitBreakerState = CircuitBreakerState.CLOSED
    private failureCount: number = 0
    private nextAttempt: number = Date.now()
    private options: CircuitBreakerOptions
    private circuitResetTimeout?: NodeJS.Timeout
    /** The trial call of the current half-open period, while it runs. */
    private trial?: symbol
    private logger = getLogger()

    /**
     * Creates a new CircuitBreaker instance
     * @param options CircuitBreaker configuration options
     */
    constructor(options?: Partial<CircuitBreakerOptions>) {
        this.options = { ...DEFAULT_OPTIONS, ...options }
        this.logger.debug(`CircuitBreaker [${this.options.name}] initialized`, {
            state: this.state,
            options: this.options,
        })
    }

    /**
     * Executes a function with circuit breaker protection.
     *
     * While the circuit is half-open, one call at a time goes through as
     * the trial: the others fail fast, as if the circuit were open, until
     * the trial closes or reopens it.
     * @param fn The function to execute
     * @param context Optional context name for logging
     * @param signal Aborted when the caller gives up. A call that fails
     *   once its signal is aborted says nothing about the service: it
     *   counts neither as a success nor as a failure, and a cancelled trial
     *   lets the next call be the trial.
     * @returns The result of the function
     * @throws CircuitOpenError if the circuit is open, or half-open with a
     *   trial in flight; otherwise whatever the function throws
     */
    async execute<T>(
        fn: () => Promise<T>,
        context?: string,
        signal?: AbortSignal
    ): Promise<T> {
        const operationName = context || 'operation'
        signal?.throwIfAborted()

        // Check if the circuit is open
        if (this.state === CircuitBreakerState.OPEN) {
            if (Date.now() < this.nextAttempt) {
                // Circuit is open and reset timeout hasn't elapsed
                this.logger.debug(
                    `CircuitBreaker [${this.options.name}] is OPEN`,
                    { operationName, nextAttempt: new Date(this.nextAttempt) }
                )
                throw new CircuitOpenError(this.options.name ?? 'default')
            }

            // Time to try a test request - transition to half-open
            this.transitionToState(CircuitBreakerState.HALF_OPEN)
        }

        let trial: symbol | undefined
        if (this.state === CircuitBreakerState.HALF_OPEN) {
            if (this.trial) {
                this.logger.debug(
                    `CircuitBreaker [${this.options.name}] is HALF_OPEN with a trial in flight`,
                    { operationName }
                )
                throw new CircuitOpenError(this.options.name ?? 'default')
            }
            trial = this.trial = Symbol(operationName)
        }

        try {
            // Execute the function
            const result = await fn()
            this.recordSuccess()
            return result
        } catch (error) {
            if (signal?.aborted) {
                // The caller gave up: no news about the service.
                this.logger.debug(
                    `CircuitBreaker [${this.options.name}] operation cancelled`,
                    { operationName, state: this.state }
                )
            } else if (
                this.options.isFailure &&
                !this.options.isFailure(error)
            ) {
                // The service answered, it just refused this request.
                this.recordSuccess()
            } else {
                this.recordFailure(operationName, error)
            }
            throw error
        } finally {
            if (trial && this.trial === trial) {
                this.trial = undefined
            }
        }
    }

    /**
     * Records that the service answered: closes a half-open circuit, and
     * restarts the count, so only consecutive failures open the circuit.
     */
    private recordSuccess(): void {
        if (this.state === CircuitBreakerState.HALF_OPEN) {
            this.reset()
        } else {
            this.failureCount = 0
        }
    }

    /**
     * Records a failure and potentially opens the circuit
     * @param operationName Name of the operation that failed
     * @param error The error that occurred
     */
    private recordFailure(operationName: string, error: unknown): void {
        this.failureCount++

        this.logger.debug(
            `CircuitBreaker [${this.options.name}] operation failed`,
            {
                operationName,
                failureCount: this.failureCount,
                state: this.state,
                error: error instanceof Error ? error.message : error,
            }
        )

        if (this.state === CircuitBreakerState.HALF_OPEN) {
            // In half-open state, a single failure reopens the circuit
            this.transitionToState(CircuitBreakerState.OPEN)
        } else if (this.failureCount >= this.options.failureThreshold) {
            // Too many failures, open the circuit
            this.transitionToState(CircuitBreakerState.OPEN)
        }
    }

    /**
     * Changes the circuit state and handles related logic
     * @param newState The state to transition to
     */
    private transitionToState(newState: CircuitBreakerState): void {
        if (newState === this.state) return

        const oldState = this.state
        this.state = newState
        // A trial belongs to one half-open period: a call still running
        // from an earlier one must not hold back the next period's trial.
        this.trial = undefined

        this.logger.info(
            `CircuitBreaker [${this.options.name}] state changed: ${oldState} -> ${newState}`
        )
        this.options.onStateChange?.(newState)

        if (newState === CircuitBreakerState.OPEN) {
            // Set next attempt time
            this.nextAttempt = Date.now() + this.options.resetTimeout

            // Clear any existing timeout
            if (this.circuitResetTimeout) {
                clearTimeout(this.circuitResetTimeout)
            }

            // Schedule transition to half-open
            this.circuitResetTimeout = setTimeout(() => {
                this.logger.info(
                    `CircuitBreaker [${this.options.name}] reset timeout elapsed, transitioning to HALF_OPEN`
                )
                this.transitionToState(CircuitBreakerState.HALF_OPEN)
            }, this.options.resetTimeout)
        }
    }

    /**
     * Resets the circuit to closed state
     */
    private reset(): void {
        this.failureCount = 0
        this.transitionToState(CircuitBreakerState.CLOSED)

        // Clear any scheduled state change
        if (this.circuitResetTimeout) {
            clearTimeout(this.circuitResetTimeout)
            this.circuitResetTimeout = undefined
        }

        this.logger.info(
            `CircuitBreaker [${this.options.name}] reset to CLOSED state`
        )
    }

    /**
     * Get the current state of the circuit breaker
     */
    getState(): CircuitBreakerState {
        return this.state
    }

    /**
     * Get the current failure count
     */
    getFailureCount(): number {
        return this.failureCount
    }
}

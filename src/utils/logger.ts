import { inspect } from 'util'
import winston from 'winston'
import { Config } from '../config/config'
import { activeTraceContext } from './tracing'

/**
 * Log levels for the application.
 * Follows the RFC5424 severity levels:
 * - error: 0
 * - warn: 1
 * - info: 2
 * - http: 3
 * - verbose: 4
 * - debug: 5
 * - silly: 6
 */
export enum LogLevel {
    ERROR = 'error',
    WARN = 'warn',
    INFO = 'info',
    HTTP = 'http',
    DEBUG = 'debug',
}

/**
 * Serializes log metadata for the console format. Errors keep their name
 * and message, and values JSON cannot represent (circular references,
 * BigInt) fall back to `util.inspect`, so logging never throws.
 */
export function formatMeta(meta: Record<string, unknown>): string {
    try {
        return JSON.stringify(meta, (_key, value) =>
            value instanceof Error
                ? { name: value.name, message: value.message }
                : value
        )
    } catch {
        return inspect(meta, { breakLength: Infinity, depth: 4 })
    }
}

/**
 * Turns an error into a plain object JSON can represent: its own fields plus
 * `name`, `message`, `stack` and `cause`, which are not enumerable and would
 * otherwise be lost (`"error":{}`).
 */
export function serializeError(error: Error): Record<string, unknown> {
    const serialized: Record<string, unknown> = {
        name: error.name,
        message: error.message,
        stack: error.stack,
    }
    Object.assign(serialized, error)
    if (error.cause !== undefined) {
        serialized.cause = error.cause
    }
    return serialized
}

/**
 * Adds `trace_id` and `span_id` of the active span, if any, so log lines can
 * be matched with their trace.
 */
export const traceContextFormat = winston.format((info) =>
    Object.assign(info, activeTraceContext())
)

/**
 * Console format: timestamp, level, message, metadata and stack.
 * @param colors - Colorize the output (off when logs go to files, as with stdio)
 */
const buildConsoleFormat = (colors: boolean) =>
    winston.format.combine(
        traceContextFormat(),
        winston.format.timestamp(),
        ...(colors ? [winston.format.colorize({ all: true })] : []),
        winston.format.printf((info) => {
            const { timestamp, level, message, stack, ...meta } = info
            delete meta.service
            const metaText =
                Object.keys(meta).length > 0 ? ` ${formatMeta(meta)}` : ''
            return `${timestamp} ${level}: ${message}${metaText}${stack ? '\n' + stack : ''}`
        })
    )

/** Colorized console format, used outside production. */
export const consoleLogFormat = buildConsoleFormat(true)

const json = winston.format.json()

/**
 * `winston.format.json()`, but errors at any depth of the metadata
 * (`logger.error('...', { error })`), and the causes and fields of those
 * errors, go through {@link serializeError}. JSON alone keeps only their
 * enumerable fields: `"error":{}` for a plain Error.
 */
export const jsonWithErrorsFormat = winston.format((info) => {
    // One object per error and entry, so the stringifier still detects
    // circular references that go through an error
    const serialized = new Map<Error, Record<string, unknown>>()
    const replacer = (_key: string, value: unknown): unknown => {
        if (value instanceof Error) {
            let plain = serialized.get(value)
            if (!plain) {
                plain = serializeError(value)
                serialized.set(value, plain)
            }
            return plain
        }
        // What logform's own replacer does: JSON has no BigInt
        return typeof value === 'bigint' ? value.toString() : value
    }
    return json.transform(info, { replacer })
})

/**
 * Structured JSON format, used in production. Errors keep their message and
 * stack whether they are logged directly or inside metadata.
 */
export const jsonLogFormat = winston.format.combine(
    traceContextFormat(),
    winston.format.timestamp(),
    winston.format.errors({ stack: true }),
    winston.format.splat(),
    jsonWithErrorsFormat()
)

export interface LoggerOptions {
    /**
     * Write every level to stderr, without colors. Required with the stdio
     * transport, where stdout carries the MCP protocol.
     */
    stderr?: boolean
}

/**
 * Creates a Winston logger instance configured for container environments.
 * All logs are directed to stdout/stderr instead of files.
 * @param config - The application configuration
 * @param options - Output stream options
 * @returns A configured logger instance
 */
export function createLogger(config: Config, options: LoggerOptions = {}) {
    // Choose format based on environment
    const logFormat =
        config.environment === 'production'
            ? jsonLogFormat
            : options.stderr
              ? buildConsoleFormat(false)
              : consoleLogFormat

    // Create the logger with configurations
    // Only use console transport which will log to stdout/stderr
    const logger = winston.createLogger({
        level: config.logging.level || 'info',
        format: logFormat,
        defaultMeta: { service: 'api-linter-mcp' },
        transports: [
            // Writes to stdout, or to stderr for every level with `stderr`
            new winston.transports.Console(
                options.stderr
                    ? { stderrLevels: Object.keys(winston.config.npm.levels) }
                    : {}
            ),
        ],
    })

    return logger
}

// Create a type for our logger
export type AppLogger = ReturnType<typeof createLogger>

// Create a class to provide a singleton logger
export class LoggerService {
    private static instance: AppLogger

    /**
     * Gets the logger instance.
     * Must call initialize first with valid config.
     */
    public static getInstance(): AppLogger {
        if (!LoggerService.instance) {
            throw new Error(
                'Logger has not been initialized. Call LoggerService.initialize first.'
            )
        }
        return LoggerService.instance
    }

    /**
     * Initializes the logger with configuration.
     * @param config - Application configuration
     * @param options - Output stream options
     */
    public static initialize(config: Config, options?: LoggerOptions): void {
        LoggerService.instance = createLogger(config, options)
    }
}

/**
 * Convenience function to get the logger instance
 * @returns The logger instance
 */
export function getLogger(): AppLogger {
    return LoggerService.getInstance()
}

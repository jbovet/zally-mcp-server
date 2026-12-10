/**
 * Starts OpenTelemetry when it is configured (see ./telemetry). Entry points
 * import this module before any other application module, so the HTTP and
 * Express instrumentations are in place when those modules load.
 */
import { startTelemetry } from './telemetry'

startTelemetry()

/**
 * The one logger of the server processes (#1589): the app, its background
 * jobs and the backup runner. Every line is one JSON object on stdout with
 * `level`, `time` and `msg`. `no-console` in eslint.config.js keeps
 * `console` calls out of src/server/.
 */

import pino, { type DestinationStream, type Level, type Logger } from 'pino';
import { withoutQueryParams } from './format-error-chain.js';

export type { Logger };

/**
 * No header reaches a line today; this is for a later
 * `request.log.info(request.headers, …)`.
 */
const REDACT_PATHS = ['req.headers.authorization', 'req.headers.cookie'];

type LogMethod = (this: unknown, ...args: unknown[]) => void;

/**
 * pino's `logMethod` hook: the values of a failed database call stay out of
 * the line (#1428). Not an `err` serializer: without a message of its own a
 * line repeats the error's as `msg`, which no serializer sees.
 */
function logWithoutQueryParams(this: unknown, args: unknown[], method: LogMethod): void {
  const [first, ...rest] = args;
  method.apply(this, [cleanLogArgument(first), ...rest]);
}

function cleanLogArgument(arg: unknown): unknown {
  if (arg instanceof Error) return withoutQueryParams(arg);
  if (typeof arg !== 'object' || arg === null || !('err' in arg)) return arg;
  return { ...arg, err: withoutQueryParams(arg.err) };
}

export interface LoggerOptions {
  level?: Level;
  /** Tests only: receives the lines instead of stdout. */
  stream?: DestinationStream;
}

export function createLogger({ level = 'info', stream }: LoggerOptions = {}): Logger {
  const options: pino.LoggerOptions = {
    level,
    redact: REDACT_PATHS,
    hooks: { logMethod: logWithoutQueryParams },
    // The container names the process; pid and hostname would only repeat it.
    base: undefined,
    timestamp: pino.stdTimeFunctions.isoTime,
    // The level by name, as Caddy writes it, not as pino's number.
    formatters: { level: (label) => ({ level: label }) },
  };
  // Synchronous, unlike pino's default: the last line before a kill is not lost.
  return pino(options, stream ?? pino.destination({ sync: true }));
}

export const logger = createLogger();

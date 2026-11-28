import pino, { type Logger } from 'pino';

export type { Logger };

export interface LoggerOptions {
  service: string;
  level?: string;
}

/** JSON logs to stdout, one line per entry, ISO timestamps, secrets and phone numbers redacted. */
export function createLogger({ service, level = 'info' }: LoggerOptions): Logger {
  return pino({
    level,
    base: { service },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
    redact: {
      censor: '[REDACTED]',
      paths: [
        'authorization',
        'password',
        'passwordHash',
        'apiKey',
        'token',
        'accessToken',
        '*.authorization',
        '*.password',
        '*.passwordHash',
        '*.apiKey',
        '*.token',
        '*.accessToken',
        '*.verificationCode',
        '*.candidatePhone',
        '*.recipientPhone',
        'headers.authorization',
        'headers["x-api-key"]',
      ],
    },
  });
}

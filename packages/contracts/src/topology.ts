import type { ServiceName } from './envelope';
import { EventTypes, type EventType } from './events';

/** Single durable topic exchange; routing key = eventType. Producers only know this name. */
export const EVENTS_EXCHANGE = 'skillpass.events';

/** Header carrying how many times a message has been retried by the consumer. */
export const RETRY_COUNT_HEADER = 'x-skillpass-retry-count';

export interface QueueDefinition {
  /** Main work queue. Owned (declared and consumed) by exactly one service. */
  name: string;
  owner: ServiceName;
  bindings: EventType[];
  /** Transient failures are retried this many times via `<name>.retry`, then sent to `<name>.dlq`. */
  maxRetries: number;
  /** Fixed per-queue delay (queue-level TTL). Fixed, not exponential: per-message TTLs in one
   *  queue only expire at the head, which would block short delays behind long ones. */
  retryDelayMs: number;
  prefetch: number;
}

export const QUEUES = {
  certificateIssuance: {
    name: 'certificate-service.issuance',
    owner: 'certificate-service',
    bindings: [EventTypes.CandidateCertificationApproved],
    maxRetries: 5,
    retryDelayMs: 5_000,
    prefetch: 10,
  },
  verificationProjection: {
    name: 'verification-service.projection',
    owner: 'verification-service',
    bindings: [EventTypes.CertificateIssued, EventTypes.CertificateRevoked, EventTypes.CertificateSuperseded],
    maxRetries: 10,
    retryDelayMs: 3_000,
    prefetch: 20,
  },
  notificationDispatch: {
    name: 'notification-service.dispatch',
    owner: 'notification-service',
    bindings: [EventTypes.CertificateIssued, EventTypes.CertificateRevoked],
    maxRetries: 5,
    retryDelayMs: 5_000,
    prefetch: 20,
  },
} as const satisfies Record<string, QueueDefinition>;

export const retryQueueName = (queue: string): string => `${queue}.retry`;
export const deadLetterQueueName = (queue: string): string => `${queue}.dlq`;

export function queuesOwnedBy(service: ServiceName): QueueDefinition[] {
  return (Object.values(QUEUES) as QueueDefinition[]).filter((q) => q.owner === service);
}

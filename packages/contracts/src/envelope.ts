import { z } from 'zod';

export const SERVICE_NAMES = [
  'workflow-service',
  'certificate-service',
  'verification-service',
  'notification-service',
] as const;
export type ServiceName = (typeof SERVICE_NAMES)[number];

/**
 * Every message on the bus is wrapped in this envelope.
 * - eventId is globally unique and is THE idempotency key for consumers (inbox table).
 * - eventType doubles as the RabbitMQ routing key.
 * - eventVersion is the payload schema version (see docs/EVENTS.md "Versioning policy").
 * - correlationId ties every event back to the originating HTTP request / user action.
 * - causationId is the eventId that caused this event (absent for user-initiated events).
 */
export const eventEnvelopeSchema = z
  .object({
    eventId: z.string().uuid(),
    eventType: z.string().min(1),
    eventVersion: z.number().int().positive(),
    occurredAt: z.string().datetime({ offset: true }),
    producer: z.enum(SERVICE_NAMES),
    aggregateType: z.string().min(1),
    aggregateId: z.string().min(1),
    correlationId: z.string().min(1).max(128),
    causationId: z.string().min(1).max(128).optional(),
    payload: z.unknown(),
  })
  .strict();

export type RawEventEnvelope = z.infer<typeof eventEnvelopeSchema>;

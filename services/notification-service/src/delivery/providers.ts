import { randomUUID } from 'node:crypto';

export type Channel = 'WHATSAPP' | 'SMS';

export interface SendRequest {
  to: string;
  body: string;
  /** Same key for every retry of one message on one channel: the provider never sends it twice. */
  idempotencyKey: string;
}

export type SendResult =
  /** The provider confirmed delivery (possibly of an earlier attempt that we saw time out). */
  | { kind: 'delivered'; providerMessageId: string; late: boolean }
  /** Definitive rejection: safe to fall back to the other channel. */
  | { kind: 'failed'; error: string }
  /** No answer in time. AMBIGUOUS: the message may or may not have been delivered. */
  | { kind: 'timeout'; error: string };

export interface MessagingProvider {
  readonly channel: Channel;
  send(req: SendRequest, timeoutMs: number): Promise<SendResult>;
}

/**
 * Behaviour rules for the stand-in providers (assignment: "fail, time out, report delivery late
 * and go offline"). Each value: `none` | `always` | `suffix:<digits>` (phone ends with digits) |
 * `rate:<0..1>` (random share of calls).
 */
export interface MockBehaviour {
  failure: string;
  /** Call hangs past the timeout; the message IS delivered anyway, and the delivery report only
   *  shows up on a later call (late delivery report). */
  timeout: string;
  /** Provider unreachable: every call fails fast. */
  offline: boolean;
}

function matches(rule: string, phone: string, random: () => number): boolean {
  if (rule === 'always') return true;
  if (rule.startsWith('suffix:')) return phone.endsWith(rule.slice(7));
  if (rule.startsWith('rate:')) return random() < Number(rule.slice(5));
  return false;
}

/**
 * In-process stand-in for a WhatsApp/SMS gateway. Keeps what it has delivered per idempotency
 * key (like real gateways do), so `delivered` counts are the ground truth for tests: how many
 * messages actually reached each phone.
 */
export class MockProvider implements MessagingProvider {
  /** idempotencyKey -> delivery */
  readonly delivered = new Map<string, { to: string; body: string; providerMessageId: string; at: Date }>();
  calls = 0;

  constructor(
    readonly channel: Channel,
    public behaviour: MockBehaviour,
    private readonly random: () => number = Math.random,
  ) {}

  async send(req: SendRequest, timeoutMs: number): Promise<SendResult> {
    this.calls += 1;
    if (this.behaviour.offline) return { kind: 'failed', error: `${this.channel} gateway unreachable (offline)` };

    const already = this.delivered.get(req.idempotencyKey);
    if (already) return { kind: 'delivered', providerMessageId: already.providerMessageId, late: true };

    if (matches(this.behaviour.failure, req.to, this.random)) {
      return { kind: 'failed', error: `${this.channel} rejected: recipient unreachable` };
    }
    if (matches(this.behaviour.timeout, req.to, this.random)) {
      // Delivered on the provider side, but our call times out before the answer arrives.
      this.delivered.set(req.idempotencyKey, { to: req.to, body: req.body, providerMessageId: randomUUID(), at: new Date() });
      await new Promise((r) => setTimeout(r, Math.min(timeoutMs, 50)));
      return { kind: 'timeout', error: `${this.channel} did not answer within ${timeoutMs}ms` };
    }
    const providerMessageId = randomUUID();
    this.delivered.set(req.idempotencyKey, { to: req.to, body: req.body, providerMessageId, at: new Date() });
    return { kind: 'delivered', providerMessageId, late: false };
  }

  deliveriesTo(phone: string): number {
    return [...this.delivered.values()].filter((d) => d.to === phone).length;
  }
}

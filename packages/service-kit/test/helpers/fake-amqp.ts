import type { ConfirmChannel, ConsumeMessage, Options } from 'amqplib';

export type ConfirmBehaviour = 'ack' | 'nack' | 'never' | 'throw';

export interface PublishedMessage {
  exchange: string;
  routingKey: string;
  content: Buffer;
  options: Options.Publish;
}

export type Settlement = { kind: 'ack' } | { kind: 'nack'; requeue: boolean };

/**
 * In-memory stand-in for an amqplib ConfirmChannel: records publishes/acks/nacks and lets a
 * test decide how the "broker" confirms each publish. No network, no RabbitMQ.
 */
export class FakeConfirmChannel {
  published: PublishedMessage[] = [];
  settlements = new Map<number, Settlement>();
  asserted: string[] = [];
  bindings: Array<[queue: string, exchange: string, key: string]> = [];
  prefetchCount: number | undefined;
  cancelled: string[] = [];
  /** Decide per publish how the broker confirms it. */
  confirm: (msg: PublishedMessage) => ConfirmBehaviour = () => 'ack';
  ackThrows = false;

  private onMessage: ((msg: ConsumeMessage | null) => void) | undefined;
  private nextTag = 1;
  private waiters = new Map<number, (s: Settlement) => void>();

  asChannel(): ConfirmChannel {
    return this as unknown as ConfirmChannel;
  }

  async assertExchange(name: string) {
    this.asserted.push(`exchange:${name}`);
    return { exchange: name };
  }
  async assertQueue(name: string) {
    this.asserted.push(`queue:${name}`);
    return { queue: name, messageCount: 0, consumerCount: 0 };
  }
  async bindQueue(queue: string, exchange: string, key: string) {
    this.bindings.push([queue, exchange, key]);
    return {};
  }
  async prefetch(n: number) {
    this.prefetchCount = n;
    return {};
  }
  async consume(_queue: string, onMessage: (msg: ConsumeMessage | null) => void) {
    this.onMessage = onMessage;
    return { consumerTag: 'ctag-test' };
  }
  async cancel(tag: string) {
    this.cancelled.push(tag);
    return {};
  }

  publish(
    exchange: string,
    routingKey: string,
    content: Buffer,
    options: Options.Publish,
    cb?: (err: unknown, ok: unknown) => void,
  ): boolean {
    const msg = { exchange, routingKey, content, options };
    const behaviour = this.confirm(msg);
    if (behaviour === 'throw') throw new Error('Channel closed');
    this.published.push(msg);
    if (behaviour === 'ack') setImmediate(() => cb?.(null, {}));
    if (behaviour === 'nack') setImmediate(() => cb?.(new Error('message nacked'), undefined));
    return true;
  }

  ack(msg: ConsumeMessage) {
    if (this.ackThrows) throw new Error('Channel closed');
    this.settle(msg.fields.deliveryTag, { kind: 'ack' });
  }
  nack(msg: ConsumeMessage, _allUpTo?: boolean, requeue = true) {
    this.settle(msg.fields.deliveryTag, { kind: 'nack', requeue });
  }

  /** Deliver a message to the consumer and wait until it is acked or nacked. */
  deliver(
    body: unknown,
    props: { headers?: Record<string, unknown>; redelivered?: boolean; messageId?: string } = {},
  ): Promise<Settlement> {
    if (!this.onMessage) throw new Error('no consumer attached');
    const deliveryTag = this.nextTag++;
    const content = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const settled = new Promise<Settlement>((resolve) => this.waiters.set(deliveryTag, resolve));
    this.onMessage({
      content,
      fields: {
        deliveryTag,
        redelivered: props.redelivered ?? false,
        exchange: 'skillpass.events',
        routingKey: 'test',
        consumerTag: 'ctag-test',
      },
      properties: {
        headers: props.headers ?? {},
        messageId: props.messageId,
        contentType: 'application/json',
      },
    } as unknown as ConsumeMessage);
    return settled;
  }

  /** Deliver without waiting (for ack-failure scenarios where no settlement is recorded). */
  deliverNoWait(body: unknown) {
    void this.deliver(body);
  }

  brokerCancel() {
    this.onMessage?.(null);
  }

  publishedTo(routingKey: string) {
    return this.published.filter((p) => p.routingKey === routingKey);
  }

  private settle(tag: number, s: Settlement) {
    this.settlements.set(tag, s);
    this.waiters.get(tag)?.(s);
    this.waiters.delete(tag);
  }
}

export const flush = () => new Promise<void>((r) => setImmediate(r));

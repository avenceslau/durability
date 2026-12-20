import { describe, expect, it } from 'vitest';
import { DurabilityScheduler, type DurabilityLifecycleEvent } from '../index';
import { DurabilityOutbox } from '../experimental';
import { contextFor, FakeStorage } from '../test-fakes';

const newScheduler = () =>
  new DurabilityScheduler({ context: contextFor(new FakeStorage()) });

const publish = (): void => undefined;
const deliver = (): void => undefined;

describe('DurabilityOutbox modes', () => {
  it('takes replace mode unless queue mode is named', async () => {
    const scheduler = newScheduler();
    const events: DurabilityLifecycleEvent[] = [];

    const onLifecycleEvent = (event: DurabilityLifecycleEvent): void => {
      events.push(event);
    };

    const byDefault = new DurabilityOutbox<string>({
      scheduler,
      channel: 'by-default',
      publish,
      onLifecycleEvent,
    });

    const replace = new DurabilityOutbox<string>({
      scheduler,
      mode: 'replace',
      channel: 'replace',
      publish,
      onLifecycleEvent,
    });

    const queue = new DurabilityOutbox<string>({
      scheduler,
      mode: 'queue',
      channel: 'queue',
      deliver,
      onLifecycleEvent,
    });

    await byDefault.stage('a', 'value');
    await replace.stage('a', 'value');
    await queue.stage('a', 'value');

    expect(
      events.flatMap((event) =>
        event.type === 'registered' && event.entityKind === 'outbox_entry'
          ? [[event.channel, event.mode, event.generation]]
          : []
      )
    ).toEqual([
      ['by-default', 'replace', '1'],
      ['replace', 'replace', '2'],
      ['queue', 'queue', '1'],
    ]);
  });

  it('rejects a mode it does not know', () => {
    expect(
      () =>
        new DurabilityOutbox({
          scheduler: newScheduler(),
          // @ts-expect-error untyped callers can name another mode
          mode: 'fifo',
          deliver,
        })
    ).toThrow('Outbox mode must be "replace" or "queue"');
  });

  it('rejects the options of queue mode in replace mode', () => {
    const scheduler = newScheduler();

    expect(
      () =>
        // @ts-expect-error deliver belongs to queue mode
        new DurabilityOutbox({ scheduler, publish, deliver })
    ).toThrow('Outbox option deliver belongs to queue mode');
    expect(
      () =>
        // @ts-expect-error onDelivered belongs to queue mode
        new DurabilityOutbox({
          scheduler,
          publish,
          onDelivered: () => undefined,
        })
    ).toThrow('Outbox option onDelivered belongs to queue mode');
    expect(
      () =>
        // @ts-expect-error onDeadLettered belongs to queue mode
        new DurabilityOutbox({
          scheduler,
          mode: 'replace',
          publish,
          onDeadLettered: () => undefined,
        })
    ).toThrow('Outbox option onDeadLettered belongs to queue mode');
    expect(
      () =>
        new DurabilityOutbox({
          scheduler,
          publish,
          // @ts-expect-error replace mode retries until acknowledged
          retries: { maxAttempts: 3 },
        })
    ).toThrow(
      'retries.maxAttempts belongs to queue mode; replace mode retries until acknowledged'
    );
  });

  it('rejects the options of replace mode in queue mode', () => {
    const scheduler = newScheduler();

    expect(
      () =>
        // @ts-expect-error publish belongs to replace mode
        new DurabilityOutbox({
          scheduler,
          mode: 'queue',
          deliver,
          publish,
        })
    ).toThrow('Outbox option publish belongs to replace mode');
    expect(
      () =>
        // @ts-expect-error maxBatchSize belongs to replace mode
        new DurabilityOutbox({
          scheduler,
          mode: 'queue',
          deliver,
          maxBatchSize: 10,
        })
    ).toThrow('Outbox option maxBatchSize belongs to replace mode');
    expect(
      () =>
        // @ts-expect-error batchDelayMs belongs to replace mode
        new DurabilityOutbox({
          scheduler,
          mode: 'queue',
          deliver,
          batchDelayMs: 10,
        })
    ).toThrow('Outbox option batchDelayMs belongs to replace mode');
  });

  it('rejects a retry delay that is not a function in either mode', () => {
    const scheduler = newScheduler();

    expect(
      () =>
        new DurabilityOutbox({
          scheduler,
          publish,
          // @ts-expect-error untyped callers can pass a delay that is not a function
          retries: { delay: 5 },
        })
    ).toThrow('retries.delay must be a function');
  });

  it('attaches a channel to one outbox, whichever its mode', () => {
    const scheduler = newScheduler();

    const replace = (channel: string) =>
      new DurabilityOutbox({ scheduler, channel, publish });

    const queue = (channel: string) =>
      new DurabilityOutbox({ scheduler, mode: 'queue', channel, deliver });

    replace('orders');
    expect(() => queue('orders')).toThrow(
      'An outbox for channel "orders" is already attached to this scheduler'
    );

    queue('shipments');
    expect(() => replace('shipments')).toThrow(
      'An outbox for channel "shipments" is already attached to this scheduler'
    );
  });
});

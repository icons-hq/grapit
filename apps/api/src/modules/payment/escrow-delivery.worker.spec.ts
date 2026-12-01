import { describe, expect, it, vi } from 'vitest';
import { EscrowDeliveryWorker } from './escrow-delivery.worker.js';
import { PG_BOSS_JOB_NAMES } from '../jobs/pgboss.provider.js';

describe('escrow delivery recovery', () => {
  it('schedules due payments on worker startup and registers the payment handler', async () => {
    const boss = { isAvailable: true, processesJobs: true, work: vi.fn(), send: vi.fn() };
    const deliveries = { enabled: true, duePayments: vi.fn().mockResolvedValue(['payment-1']), process: vi.fn() };
    const worker = new EscrowDeliveryWorker(boss as never, deliveries as never);
    try {
      await worker.onModuleInit();
      expect(boss.send).toHaveBeenCalledWith(PG_BOSS_JOB_NAMES.escrowDelivery, { paymentId: 'payment-1' },
        { singletonKey: 'payment-1', singletonSeconds: 300 });
      const [queue, handler] = boss.work.mock.calls[0]!;
      expect(queue).toBe(PG_BOSS_JOB_NAMES.escrowDelivery);
      await handler([{ data: { paymentId: 'payment-1' } }]);
      expect(deliveries.process).toHaveBeenCalledWith('payment-1');
    } finally { worker.onModuleDestroy(); }
  });

  it.each([[false, true], [true, false]])('skips the sweep when enabled=%s and processesJobs=%s', async (enabled, processesJobs) => {
    const boss = { isAvailable: true, processesJobs, work: vi.fn(), send: vi.fn() };
    const deliveries = { enabled, duePayments: vi.fn() };
    await new EscrowDeliveryWorker(boss as never, deliveries as never).onModuleInit();
    expect(boss.work).not.toHaveBeenCalled();
    expect(deliveries.duePayments).not.toHaveBeenCalled();
  });
});

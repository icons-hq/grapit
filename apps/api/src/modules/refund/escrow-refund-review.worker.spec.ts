import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigService } from '@nestjs/config';
import { setRunDeadline } from '../../common/run-deadline.js';
import { EscrowRefundReviewWorker } from './escrow-refund-review.worker.js';

function fixture(processesJobs = true) {
  const boss = { isAvailable: true, processesJobs, work: vi.fn(), send: vi.fn().mockResolvedValue('job') };
  const db = { execute: vi.fn().mockResolvedValue({ rows: [{ id: 'refund', attempt: 'attempt' }] }) };
  const refunds = { resumeConfirmedEscrowRefund: vi.fn() };
  const worker = new EscrowRefundReviewWorker(db as never, new ConfigService({ TOSS_ESCROW_DELIVERY_ENABLED: 'true' }),
    refunds as never, boss as never);
  return { worker, boss, db, refunds };
}

afterEach(() => setRunDeadline(null));

describe('escrow refund review queue', () => {
  it('never calls Toss on startup or in a producer-only process', async () => {
    const { worker, boss, db, refunds } = fixture(false);
    await worker.onModuleInit();
    expect(boss.work).not.toHaveBeenCalled();
    expect(db.execute).not.toHaveBeenCalled();
    expect(refunds.resumeConfirmedEscrowRefund).not.toHaveBeenCalled();
  });

  it('leaves a failed enqueue due without advancing its polling clock', async () => {
    const { worker, boss, db, refunds } = fixture();
    boss.send.mockRejectedValueOnce(new Error('queue unavailable'));
    try {
      await worker.onModuleInit();
      expect(boss.send).toHaveBeenCalledOnce();
      expect(db.execute).toHaveBeenCalledOnce();
      expect(refunds.resumeConfirmedEscrowRefund).not.toHaveBeenCalled();
    } finally { await worker.onModuleDestroy(); }
  });

  it('declines external requests at the deadline and during shutdown so pg-boss can retry the job', async () => {
    const { worker, boss, refunds } = fixture();
    await worker.onModuleInit();
    const handler = boss.work.mock.calls[0]![1];
    const job = [{ data: { refundId: 'refund' } }];
    try {
      expect(refunds.resumeConfirmedEscrowRefund).not.toHaveBeenCalled();
      await handler(job);
      const budget = refunds.resumeConfirmedEscrowRefund.mock.calls[0]![1];
      expect(budget()).toBeGreaterThan(0);
      setRunDeadline(Date.now());
      expect(() => budget()).toThrow('worker window');
      await expect(handler(job)).rejects.toThrow('worker window');
    } finally { await worker.onModuleDestroy(); }
    setRunDeadline(null);
    await expect(handler(job)).rejects.toThrow('worker window');
    expect(refunds.resumeConfirmedEscrowRefund).toHaveBeenCalledTimes(1);
  });
});

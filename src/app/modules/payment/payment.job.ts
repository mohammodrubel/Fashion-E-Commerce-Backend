import { retryUnsentNotifications } from '../order/order.notification';
import { PaymentService } from './payment.service';

const INTERVAL_MS = 60 * 1000;

// Every step is idempotent, so overlapping servers would be safe; the flag only
// stops one process from piling up slow runs.
export const startPaymentJobs = () => {
  let running = false;

  const run = async () => {
    if (running) return;
    running = true;
    try {
      await PaymentService.reconcilePending();
      await PaymentService.expireUnpaidOrders();
      await retryUnsentNotifications();
    } catch (error) {
      console.error('Payment job failed:', error instanceof Error ? error.message : error);
    } finally {
      running = false;
    }
  };

  return setInterval(run, INTERVAL_MS);
};

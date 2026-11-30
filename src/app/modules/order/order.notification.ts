import prisma from '../../utils/prisma';
import { mailer } from '../../utils/email';
import { buildOrderEmail } from '../../utils/orderEmail';

const RETRY_AFTER_MS = 5 * 60 * 1000;
const GIVE_UP_AFTER_MS = 24 * 60 * 60 * 1000;

// The unique (orderId, event) row is the claim: whoever creates it (or reclaims
// a stale unsent one) is the only sender.
const claim = async (orderId: string, event: string) => {
  const created = await prisma.emailNotification.createMany({
    data: [{ orderId, event }],
    skipDuplicates: true,
  });
  if (created.count) return true;

  const reclaimed = await prisma.emailNotification.updateMany({
    where: {
      orderId,
      event,
      sentAt: null,
      updatedAt: { lt: new Date(Date.now() - RETRY_AFTER_MS) },
    },
    data: { updatedAt: new Date() },
  });
  return reclaimed.count === 1;
};

/** Sends one order email at most once. Never throws: email cannot break an order. */
export const notifyOrder = async (orderId: string, event: string): Promise<void> => {
  try {
    if (!(await claim(orderId, event))) return;

    const order = await prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: {
        items: true,
        transactions: { orderBy: { createdAt: 'desc' } },
        refunds: true,
      },
    });
    if (!order.customerEmail) return;

    await mailer.send({ to: order.customerEmail, ...buildOrderEmail(order, event) });

    await prisma.emailNotification.updateMany({
      where: { orderId, event },
      data: { sentAt: new Date() },
    });
  } catch (error) {
    console.error(
      `Order email "${event}" for order ${orderId} failed:`,
      error instanceof Error ? error.message : error,
    );
  }
};

export const retryUnsentNotifications = async () => {
  const pending = await prisma.emailNotification.findMany({
    where: {
      sentAt: null,
      createdAt: { gt: new Date(Date.now() - GIVE_UP_AFTER_MS) },
      updatedAt: { lt: new Date(Date.now() - RETRY_AFTER_MS) },
    },
    take: 20,
  });
  for (const row of pending) {
    await notifyOrder(row.orderId, row.event);
  }
};

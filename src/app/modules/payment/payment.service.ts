import httpStatus from 'http-status';
import {
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
  PaymentTransactionStatus,
  Prisma,
} from '@prisma/client';
import prisma from '../../utils/prisma';
import AppError from '../../errors/AppError';
import config from '../../config';
import { toMinor } from '../../utils/money';
import { invalidateAnnouncements } from '../coupon/coupon.service';
import { notifyOrder } from '../order/order.notification';
import {
  addHistory,
  cancelOrder,
  holdStock,
  lockOrder,
  redeemCoupon,
  SYSTEM_ACTOR,
  TRANSACTION_OPTIONS,
} from '../order/order.lifecycle';
import { createMerchantTransactionId, EpsBusyError, EpsClient } from './eps.client';

export type CallbackHint = 'success' | 'fail' | 'cancel';

const MAX_ATTEMPTS = 10;
const RECONCILE_AFTER_MS = 2 * 60 * 1000;
// Each unfinished attempt is asked about at most this often.
const RECHECK_EVERY_MS = 3 * 60 * 1000;
// If the gateway cannot be asked for this long, an unpaid order expires anyway.
const FORCE_EXPIRE_AFTER_MS = 24 * 60 * 60 * 1000;

const OPEN: PaymentTransactionStatus[] = [
  PaymentTransactionStatus.INITIATED,
  PaymentTransactionStatus.PENDING,
];

const MONEY_RECEIVED: PaymentStatus[] = [
  PaymentStatus.PAID,
  PaymentStatus.REFUNDED,
  PaymentStatus.PARTIALLY_REFUNDED,
];

type Verification = Awaited<ReturnType<typeof EpsClient.verifyTransaction>>;

// ---------------------------------------------------------------------------
// Starting a payment
// ---------------------------------------------------------------------------
const startPayment = async (orderId: string, ipAddress: string) => {
  const order = await prisma.order.findUniqueOrThrow({
    where: { id: orderId },
    include: {
      items: { include: { product: { select: { category: { select: { name: true } } } } } },
      _count: { select: { transactions: true } },
    },
  });

  if (order._count.transactions >= MAX_ATTEMPTS) {
    throw new AppError(
      httpStatus.TOO_MANY_REQUESTS,
      'Too many payment attempts for this order. Please place a new order.',
    );
  }

  const transaction = await prisma.paymentTransaction.create({
    data: {
      orderId,
      merchantTransactionId: createMerchantTransactionId(),
      amount: order.total,
      currency: order.currency,
    },
  });

  try {
    const result = await EpsClient.initializePayment({
      merchantTransactionId: transaction.merchantTransactionId,
      orderNumber: order.orderNumber,
      orderId: order.id,
      amount: Number(order.total),
      ipAddress,
      callbackBase: `${config.backend_url}/api/payment/eps/callback/${transaction.merchantTransactionId}`,
      customer: {
        name: order.shippingName,
        email: order.customerEmail,
        phone: order.shippingPhone,
        address: order.shippingAddress,
        city: order.shippingCity,
        state: order.shippingDistrict || order.shippingCity,
        postcode: order.shippingPostalCode || '1000',
      },
      products: order.items.map((item) => ({
        name: item.productName,
        quantity: item.quantity,
        unitPrice: Number(item.unitPrice),
        category: item.product?.category.name ?? 'general',
      })),
    });

    await prisma.$transaction([
      prisma.paymentTransaction.update({
        where: { id: transaction.id },
        data: { status: PaymentTransactionStatus.PENDING, ...result },
      }),
      prisma.order.updateMany({
        where: { id: orderId, paymentStatus: { notIn: MONEY_RECEIVED } },
        data: { paymentStatus: PaymentStatus.PENDING },
      }),
    ]);

    return { redirectUrl: result.redirectUrl };
  } catch (error) {
    const reason = error instanceof AppError ? error.message : 'Payment could not be started';
    await prisma.$transaction([
      prisma.paymentTransaction.update({
        where: { id: transaction.id },
        data: { status: PaymentTransactionStatus.FAILED, failureReason: reason },
      }),
      prisma.order.updateMany({
        where: { id: orderId, paymentStatus: { notIn: MONEY_RECEIVED } },
        data: { paymentStatus: PaymentStatus.FAILED },
      }),
    ]);
    if (error instanceof AppError) throw error;
    console.error('EPS initialization failed:', error instanceof Error ? error.message : error);
    throw new AppError(httpStatus.BAD_GATEWAY, reason);
  }
};

// ---------------------------------------------------------------------------
// Applying verified results
// ---------------------------------------------------------------------------
const applySuccess = async (transactionId: string, orderId: string, result: Verification) => {
  const applied = await prisma.$transaction(async (tx) => {
    const order = await lockOrder(tx, orderId);

    // Exactly once: only the first caller moves the transaction to SUCCESS.
    const claimed = await tx.paymentTransaction.updateMany({
      where: { id: transactionId, status: { not: PaymentTransactionStatus.SUCCESS } },
      data: {
        status: PaymentTransactionStatus.SUCCESS,
        gatewayTransactionId: result.gatewayTransactionId ?? undefined,
        financialEntity: result.financialEntity,
        gatewayResponse: result.raw as Prisma.InputJsonValue,
        failureReason: null,
        verifiedAt: new Date(),
      },
    });
    if (!claimed.count) return false;

    if (MONEY_RECEIVED.includes(order.paymentStatus)) {
      await tx.order.update({
        where: { id: orderId },
        data: { needsAttention: 'Customer paid more than once: refund the extra payment' },
      });
      await addHistory(tx, orderId, 'A second successful payment was received');
      return false;
    }

    const paid = { paymentStatus: PaymentStatus.PAID, paidAt: new Date(), expiresAt: null };

    if (order.status === OrderStatus.CANCELLED) {
      // Paid after it expired: take the stock again if it is still there.
      const revived =
        order.cancelledBy === SYSTEM_ACTOR
          ? await holdStock(
              tx,
              order.items.map((i) => ({
                // A variant deleted since the sale must not draw product stock.
                productId: !i.variantId && i.sizeName ? null : i.productId,
                variantId: i.variantId,
                quantity: i.quantity,
                name: i.productName,
              })),
              { orderId },
            )
          : null;

      if (revived?.ok) {
        for (const [index, item] of order.items.entries()) {
          await tx.orderItem.update({
            where: { id: item.id },
            data: { productStockDeducted: revived.productStockDeducted[index] },
          });
        }
        await tx.order.update({
          where: { id: orderId },
          data: {
            ...paid,
            status: OrderStatus.CONFIRMED,
            stockHeld: true,
            cancelledAt: null,
            cancelledBy: null,
            cancelReason: null,
          },
        });
        await redeemCoupon(tx, orderId);
        await addHistory(tx, orderId, 'Late payment verified; order restored');
      } else {
        await tx.order.update({
          where: { id: orderId },
          data: {
            ...paid,
            needsAttention: 'Payment received for a cancelled order: refund the customer',
          },
        });
        await addHistory(tx, orderId, 'Payment received after the order was cancelled');
      }
      return true;
    }

    await tx.order.update({
      where: { id: orderId },
      data: {
        ...paid,
        status: order.status === OrderStatus.PENDING ? OrderStatus.CONFIRMED : order.status,
      },
    });
    await redeemCoupon(tx, orderId);
    await addHistory(tx, orderId, 'Payment verified with EPS');
    return true;
  }, TRANSACTION_OPTIONS);

  if (applied) {
    invalidateAnnouncements();
    void notifyOrder(orderId, 'PAYMENT_SUCCESS');
  }
};

const applyFailure = async (
  transactionId: string,
  orderId: string,
  status: PaymentTransactionStatus,
  reason: string,
  result: Verification,
) => {
  const applied = await prisma.$transaction(async (tx) => {
    await lockOrder(tx, orderId);

    const claimed = await tx.paymentTransaction.updateMany({
      where: { id: transactionId, status: { in: OPEN } },
      data: {
        status,
        failureReason: reason,
        gatewayResponse: result.raw as Prisma.InputJsonValue,
        verifiedAt: new Date(),
      },
    });
    if (!claimed.count) return false;

    const stillOpen = await tx.paymentTransaction.count({
      where: { orderId, status: { in: OPEN } },
    });
    if (stillOpen) return true;

    // The order keeps its stock until it expires so the customer can retry.
    const updated = await tx.order.updateMany({
      where: { id: orderId, status: OrderStatus.PENDING, paymentStatus: { notIn: MONEY_RECEIVED } },
      data: {
        paymentStatus:
          status === PaymentTransactionStatus.CANCELLED
            ? PaymentStatus.CANCELLED
            : PaymentStatus.FAILED,
      },
    });
    if (updated.count) await addHistory(tx, orderId, reason);
    return true;
  }, TRANSACTION_OPTIONS);

  if (applied) void notifyOrder(orderId, `PAYMENT_FAILED:${transactionId}`);
};

/**
 * Asks EPS about one attempt and applies the answer. The redirect that brought
 * the customer back is only a hint and can never mark anything paid.
 */
const syncTransaction = async (merchantTransactionId: string, hint?: CallbackHint) => {
  const transaction = await prisma.paymentTransaction.findUnique({
    where: { merchantTransactionId },
  });
  if (!transaction) return null;
  if (transaction.status === PaymentTransactionStatus.SUCCESS) return transaction.orderId;

  const result = await EpsClient.verifyTransaction(merchantTransactionId);
  const { id, orderId } = transaction;

  if (result.isSuccess) {
    const matches =
      result.merchantTransactionId === merchantTransactionId &&
      result.amount !== null &&
      toMinor(result.amount) === toMinor(transaction.amount);

    if (matches) {
      await applySuccess(id, orderId, result);
    } else {
      await prisma.$transaction([
        prisma.paymentTransaction.update({
          where: { id },
          data: {
            status: PaymentTransactionStatus.FAILED,
            failureReason: 'Gateway details do not match this order',
            gatewayResponse: result.raw as Prisma.InputJsonValue,
            verifiedAt: new Date(),
          },
        }),
        prisma.order.update({
          where: { id: orderId },
          data: { needsAttention: 'EPS reported a payment that does not match: check manually' },
        }),
      ]);
    }
  } else if (hint === 'cancel') {
    await applyFailure(
      id,
      orderId,
      PaymentTransactionStatus.CANCELLED,
      'Payment cancelled by customer',
      result,
    );
  } else if (hint === 'fail') {
    await applyFailure(id, orderId, PaymentTransactionStatus.FAILED, 'Payment failed', result);
  } else {
    await prisma.paymentTransaction.updateMany({
      where: { id, status: { in: OPEN } },
      data: { gatewayResponse: result.raw as Prisma.InputJsonValue, verifiedAt: new Date() },
    });
  }

  return orderId;
};

/** Re-checks every attempt of an order that has not succeeded. */
const syncOrder = async (orderId: string) => {
  const attempts = await prisma.paymentTransaction.findMany({
    where: { orderId, status: { not: PaymentTransactionStatus.SUCCESS } },
    orderBy: { createdAt: 'desc' },
  });
  for (const attempt of attempts) {
    await syncTransaction(attempt.merchantTransactionId);
  }
};

const findOwnOrder = async (orderId: string, userId: string, isAdmin = false) => {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order || (!isAdmin && order.userId !== userId)) {
    throw new AppError(httpStatus.NOT_FOUND, 'No order found with this id');
  }
  if (order.paymentMethod !== PaymentMethod.EPS) {
    throw new AppError(httpStatus.BAD_REQUEST, 'This order is not paid online');
  }
  return order;
};

// Orders with a payment being started in this process.
const starting = new Set<string>();
const STUCK_START_MS = 30 * 1000;

const startingAlready = () =>
  new AppError(httpStatus.CONFLICT, 'A payment is already being started. Please wait a moment.');

const RetryPayment = async (orderId: string, userId: string, ipAddress: string) => {
  await findOwnOrder(orderId, userId);
  if (starting.has(orderId)) throw startingAlready();
  starting.add(orderId);
  try {
    return await retry(orderId, ipAddress);
  } finally {
    starting.delete(orderId);
  }
};

const retry = async (orderId: string, ipAddress: string) => {
  // Also covers another server process that is talking to the gateway now.
  const inFlight = await prisma.paymentTransaction.count({
    where: {
      orderId,
      status: PaymentTransactionStatus.INITIATED,
      createdAt: { gt: new Date(Date.now() - STUCK_START_MS) },
    },
  });
  if (inFlight) throw startingAlready();

  // An earlier attempt may already have been paid: check before charging again.
  await syncOrder(orderId);

  const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
  if (MONEY_RECEIVED.includes(order.paymentStatus)) {
    throw new AppError(httpStatus.CONFLICT, 'This order is already paid');
  }
  if (
    order.status !== OrderStatus.PENDING ||
    !order.stockHeld ||
    (order.expiresAt && order.expiresAt <= new Date())
  ) {
    throw new AppError(httpStatus.CONFLICT, 'This order can no longer be paid. Please order again.');
  }

  return startPayment(orderId, ipAddress);
};

const VerifyPayment = async (orderId: string, userId: string, isAdmin: boolean) => {
  await findOwnOrder(orderId, userId, isAdmin);
  await syncOrder(orderId);

  return prisma.order.findUniqueOrThrow({
    where: { id: orderId },
    select: { id: true, orderNumber: true, status: true, paymentStatus: true },
  });
};

// ---------------------------------------------------------------------------
// Background reconciliation
// ---------------------------------------------------------------------------

// Catches payments whose customer never made it back to the site.
const reconcilePending = async () => {
  const attempts = await prisma.paymentTransaction.findMany({
    where: {
      status: { in: OPEN },
      createdAt: { lt: new Date(Date.now() - RECONCILE_AFTER_MS) },
      OR: [
        { verifiedAt: null },
        { verifiedAt: { lt: new Date(Date.now() - RECHECK_EVERY_MS) } },
      ],
      order: { status: OrderStatus.PENDING },
    },
    orderBy: { updatedAt: 'asc' },
    take: 25,
  });
  for (const attempt of attempts) {
    try {
      await syncTransaction(attempt.merchantTransactionId);
    } catch (error) {
      console.error('Payment reconciliation failed:', error instanceof Error ? error.message : error);
      // Asking again now would only extend the gateway's rate limit.
      if (error instanceof EpsBusyError) return;
    }
  }
};

const expireUnpaidOrders = async (now: Date = new Date()) => {
  const where: Prisma.OrderWhereInput = {
    paymentMethod: PaymentMethod.EPS,
    status: OrderStatus.PENDING,
    paymentStatus: { notIn: MONEY_RECEIVED },
    expiresAt: { lte: now },
  };
  const orders = await prisma.order.findMany({
    where,
    orderBy: { expiresAt: 'asc' },
    take: 25,
  });

  for (const order of orders) {
    try {
      await syncOrder(order.id);
    } catch (error) {
      console.error('Payment check before expiry failed:', error instanceof Error ? error.message : error);
      if (now.getTime() - order.expiresAt!.getTime() < FORCE_EXPIRE_AFTER_MS) continue;
    }

    const expired = await prisma.$transaction(async (tx) => {
      const locked = await lockOrder(tx, order.id);
      if (!(await tx.order.count({ where: { ...where, id: order.id } }))) return false;
      await cancelOrder(tx, locked, {
        actor: SYSTEM_ACTOR,
        reason: 'Payment was not completed in time',
      });
      return true;
    }, TRANSACTION_OPTIONS);

    if (expired) {
      invalidateAnnouncements();
      void notifyOrder(order.id, 'ORDER_CANCELLED');
    }
  }
};

const findOrderId = async (merchantTransactionId: string) =>
  (await prisma.paymentTransaction.findUnique({ where: { merchantTransactionId } }))?.orderId;

export const PaymentService = {
  findOrderId,
  startPayment,
  syncTransaction,
  syncOrder,
  RetryPayment,
  VerifyPayment,
  reconcilePending,
  expireUnpaidOrders,
};

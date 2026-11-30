import { createHash, randomBytes } from 'crypto';
import httpStatus from 'http-status';
import {
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
  PaymentTransactionStatus,
  Prisma,
  RedemptionStatus,
  StockMovementType,
  User,
} from '@prisma/client';
import prisma from '../../utils/prisma';
import AppError from '../../errors/AppError';
import config from '../../config';
import calculatePagination, { PaginationOptions } from '../../utils/pagination';
import { formatTaka, fromMinor, toMinor } from '../../utils/money';
import { buildQuote } from '../checkout/checkout.service';
import { invalidateAnnouncements, normalizeCode } from '../coupon/coupon.service';
import { isEpsConfigured } from '../payment/eps.client';
import { PaymentService } from '../payment/payment.service';
import { notifyOrder } from './order.notification';
import {
  addHistory,
  cancelOrder,
  holdStock,
  lockOrder,
  releaseStock,
  TRANSACTION_OPTIONS,
} from './order.lifecycle';
import {
  CreateOrderPayload,
  OrderFilters,
  RefundPayload,
  UpdateStatusPayload,
} from './order.interface';

const conflict = (message: string): never => {
  throw new AppError(httpStatus.CONFLICT, message);
};

const badRequest = (message: string): never => {
  throw new AppError(httpStatus.BAD_REQUEST, message);
};

const notFound = (): never => {
  throw new AppError(httpStatus.NOT_FOUND, 'No order found with this id');
};

const detailInclude = {
  items: { orderBy: { createdAt: 'asc' as const } },
  transactions: { orderBy: { createdAt: 'desc' as const } },
  history: { orderBy: { createdAt: 'asc' as const } },
  refunds: { orderBy: { createdAt: 'desc' as const } },
};

type OrderDetail = Prisma.OrderGetPayload<{ include: typeof detailInclude }>;

const CUSTOMER_CANCELLABLE: OrderStatus[] = [OrderStatus.PENDING, OrderStatus.CONFIRMED];

const TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PENDING: [OrderStatus.CONFIRMED, OrderStatus.CANCELLED],
  CONFIRMED: [OrderStatus.PROCESSING, OrderStatus.CANCELLED],
  PROCESSING: [OrderStatus.SHIPPED, OrderStatus.CANCELLED],
  SHIPPED: [OrderStatus.DELIVERED, OrderStatus.RETURNED],
  DELIVERED: [OrderStatus.RETURNED],
  CANCELLED: [],
  RETURNED: [],
};

const isUnpaidOnline = (order: { paymentMethod: PaymentMethod; paymentStatus: PaymentStatus }) =>
  order.paymentMethod === PaymentMethod.EPS &&
  order.paymentStatus !== PaymentStatus.PAID &&
  order.paymentStatus !== PaymentStatus.REFUNDED &&
  order.paymentStatus !== PaymentStatus.PARTIALLY_REFUNDED;

// What a customer may see: no internal notes or raw gateway data.
const forCustomer = (order: OrderDetail) => {
  const {
    needsAttention: _attention,
    idempotencyKey: _key,
    requestHash: _hash,
    transactions,
    history,
    refunds,
    ...rest
  } = order;

  return {
    ...rest,
    transactions: transactions.map(({ gatewayResponse: _raw, redirectUrl: _url, ...t }) => t),
    history: history.map(({ changedById: _by, ...entry }) => entry),
    refunds: refunds.map(({ createdById: _by, ...refund }) => refund),
    canCancel: CUSTOMER_CANCELLABLE.includes(order.status),
    canRetryPayment:
      isUnpaidOnline(order) &&
      order.status === OrderStatus.PENDING &&
      order.stockHeld &&
      (!order.expiresAt || order.expiresAt > new Date()),
  };
};

const forAdmin = (order: OrderDetail) => {
  const allowed = TRANSITIONS[order.status].filter(
    (next) => next === OrderStatus.CANCELLED || !isUnpaidOnline(order),
  );
  return {
    ...order,
    allowedStatuses: allowed,
    canMarkPaid:
      order.paymentMethod === PaymentMethod.COD &&
      order.paymentStatus === PaymentStatus.PENDING &&
      order.status !== OrderStatus.CANCELLED &&
      order.status !== OrderStatus.RETURNED,
    refundableAmount: fromMinor(refundableMinor(order)),
  };
};

// Money actually received and not yet returned (includes duplicate payments).
const refundableMinor = (order: OrderDetail) => {
  const online = order.transactions
    .filter((t) => t.status === PaymentTransactionStatus.SUCCESS)
    .reduce((sum, t) => sum + toMinor(t.amount), 0);
  const received =
    online ||
    (order.paymentStatus === PaymentStatus.PAID ||
    order.paymentStatus === PaymentStatus.PARTIALLY_REFUNDED ||
    order.paymentStatus === PaymentStatus.REFUNDED
      ? toMinor(order.total)
      : 0);
  return Math.max(received - toMinor(order.refundedAmount), 0);
};

const findDetail = async (id: string) => {
  const order = await prisma.order.findUnique({ where: { id }, include: detailInclude });
  return order ?? notFound();
};

const findOwnDetail = async (userId: string, id: string) => {
  const order = await findDetail(id);
  return order.userId === userId ? order : notFound();
};

// ---------------------------------------------------------------------------
// Creating orders
// ---------------------------------------------------------------------------
const hashRequest = (payload: CreateOrderPayload) => {
  const items = payload.items
    .map((i) =>
      [i.productId, i.variantId ?? '', i.sizeId ?? '', i.colorId ?? '', i.quantity].join(':'),
    )
    .sort();
  const { fullName, phone, addressLine, city, district, postalCode } = payload.shipping;

  return createHash('sha256')
    .update(
      JSON.stringify([
        items,
        payload.couponCode ? normalizeCode(payload.couponCode) : '',
        payload.shippingMethodId,
        payload.paymentMethod,
        [fullName, phone, addressLine, city, district ?? '', postalCode ?? ''],
      ]),
    )
    .digest('hex');
};

const createOrderNumber = () => {
  const day = new Date().toISOString().slice(2, 10).replace(/-/g, '');
  return `ORD-${day}-${randomBytes(4).toString('hex').toUpperCase()}`;
};

const findByKey = (userId: string, idempotencyKey: string) =>
  prisma.order.findUnique({
    where: { userId_idempotencyKey: { userId, idempotencyKey } },
    include: detailInclude,
  });

const replay = (order: OrderDetail, requestHash: string) => {
  if (order.requestHash !== requestHash) {
    conflict('This checkout was already used for a different order. Please try again.');
  }
  const open = order.transactions.find(
    (t) => t.status === PaymentTransactionStatus.PENDING && t.redirectUrl,
  );
  return {
    order: forCustomer(order),
    redirectUrl: isUnpaidOnline(order) && order.stockHeld ? (open?.redirectUrl ?? null) : null,
    paymentError: null as string | null,
    duplicate: true,
  };
};

const persistOrder = (user: User, payload: CreateOrderPayload, requestHash: string) =>
  prisma.$transaction(async (tx) => {
    if (payload.couponCode?.trim()) {
      // Row lock: concurrent orders using this coupon are counted one at a time.
      await tx.coupon.updateMany({
        where: { code: normalizeCode(payload.couponCode) },
        data: { updatedAt: new Date() },
      });
    }

    const quote = await buildQuote(tx, payload, user.id);

    const badLine = quote.lines.find((line) => line.error);
    if (badLine) conflict(`${badLine.name}: ${badLine.error}`);
    if (quote.shippingError) badRequest(quote.shippingError);
    if (quote.couponError) badRequest(quote.couponError);

    // Row lock on the customer, so simultaneous orders are counted one at a time.
    await tx.user.update({ where: { id: user.id }, data: { updatedAt: new Date() } });
    const pending = await tx.order.count({
      where: {
        userId: user.id,
        status: OrderStatus.PENDING,
        paymentStatus: { not: PaymentStatus.PAID },
      },
    });
    if (pending >= config.max_pending_orders) {
      throw new AppError(
        httpStatus.TOO_MANY_REQUESTS,
        `You have ${pending} unconfirmed orders. Pay or cancel one before ordering again.`,
      );
    }

    const { totals, available } = quote;
    const total = fromMinor(totals.total);
    if (payload.expectedTotal !== undefined && toMinor(payload.expectedTotal) !== totals.total) {
      conflict(`Prices have changed. The new total is ${formatTaka(total)}. Please review it.`);
    }

    // Nothing to charge: the order needs no payment step.
    const free = totals.total === 0;
    const online = payload.paymentMethod === PaymentMethod.EPS && !free;
    const { shipping } = payload;

    const order = await tx.order.create({
      data: {
        orderNumber: createOrderNumber(),
        userId: user.id,
        status: free ? OrderStatus.CONFIRMED : OrderStatus.PENDING,
        paymentMethod: payload.paymentMethod,
        paymentStatus: free ? PaymentStatus.PAID : PaymentStatus.PENDING,
        paidAt: free ? new Date() : null,
        originalSubtotal: fromMinor(totals.originalSubtotal),
        productDiscount: fromMinor(totals.productDiscount),
        subtotal: fromMinor(totals.subtotal),
        couponDiscount: fromMinor(totals.couponDiscount),
        shippingCost: fromMinor(totals.shippingCost),
        shippingDiscount: fromMinor(totals.shippingDiscount),
        discount: fromMinor(
          totals.productDiscount + totals.couponDiscount + totals.shippingDiscount,
        ),
        total,
        couponId: quote.coupon?.id,
        couponCode: quote.coupon?.code,
        couponTitle: quote.coupon?.title,
        customerName: user.name,
        customerEmail: user.email,
        customerPhone: user.phone,
        shippingMethodName: `${quote.shipping!.name} (${quote.shipping!.zone})`,
        shippingName: shipping.fullName.trim(),
        shippingPhone: shipping.phone.trim(),
        shippingAddress: shipping.addressLine.trim(),
        shippingCity: shipping.city.trim(),
        shippingDistrict: shipping.district?.trim() || null,
        shippingPostalCode: shipping.postalCode?.trim() || null,
        customerNote: payload.note?.trim() || null,
        idempotencyKey: payload.idempotencyKey,
        requestHash,
        stockHeld: true,
        expiresAt: online
          ? new Date(Date.now() + config.order_payment_ttl_minutes * 60 * 1000)
          : null,
      },
    });

    const held = await holdStock(tx, available, { orderId: order.id, userId: user.id });
    if (!held.ok) conflict(held.message);
    const deducted = held.ok ? held.productStockDeducted : [];

    await tx.orderItem.createMany({
      data: available.map((line, index) => {
        const unitMinor = line.originalUnitMinor - line.unitDiscountMinor;
        return {
          orderId: order.id,
          productId: line.productId,
          variantId: line.variantId,
          productName: line.name,
          image: line.image,
          sizeName: line.sizeName,
          colorName: line.colorName,
          sku: line.sku,
          originalUnitPrice: fromMinor(line.originalUnitMinor),
          productDiscount: fromMinor(line.unitDiscountMinor),
          unitPrice: fromMinor(unitMinor),
          quantity: line.quantity,
          couponDiscount: fromMinor(totals.lineCouponDiscounts[index]),
          total: fromMinor(unitMinor * line.quantity),
          productStockDeducted: deducted[index],
        };
      }),
    });

    if (quote.coupon) {
      // Cash orders use the coupon now; online orders only reserve it until paid.
      await tx.couponRedemption.create({
        data: {
          couponId: quote.coupon.id,
          userId: user.id,
          orderId: order.id,
          discountAmount: fromMinor(totals.couponDiscount + totals.shippingDiscount),
          status: online ? RedemptionStatus.RESERVED : RedemptionStatus.REDEEMED,
          redeemedAt: online ? null : new Date(),
        },
      });
    }

    await addHistory(tx, order.id, 'Order placed', user.id);
    return { id: order.id, online };
  }, TRANSACTION_OPTIONS);

const CreateOrder = async (user: User, payload: CreateOrderPayload, ipAddress: string) => {
  const requestHash = hashRequest(payload);

  const existing = await findByKey(user.id, payload.idempotencyKey);
  if (existing) return replay(existing, requestHash);

  if (payload.paymentMethod === PaymentMethod.EPS && !isEpsConfigured()) {
    throw new AppError(httpStatus.SERVICE_UNAVAILABLE, 'Online payment is not available');
  }

  let created: { id: string; online: boolean };
  try {
    created = await persistOrder(user, payload, requestHash);
  } catch (error) {
    // A simultaneous submit with the same key won the race: return its order.
    const winner = await findByKey(user.id, payload.idempotencyKey);
    if (winner) return replay(winner, requestHash);
    throw error;
  }

  invalidateAnnouncements();

  let redirectUrl: string | null = null;
  let paymentError: string | null = null;

  if (created.online) {
    try {
      ({ redirectUrl } = await PaymentService.startPayment(created.id, ipAddress));
    } catch (error) {
      // The order stands; the customer can retry payment from its page.
      paymentError = error instanceof Error ? error.message : 'Payment could not be started';
    }
  } else {
    void notifyOrder(created.id, 'ORDER_CONFIRMATION');
  }

  return {
    order: forCustomer(await findDetail(created.id)),
    redirectUrl,
    paymentError,
    duplicate: false,
  };
};

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------
const buildWhere = (filters: OrderFilters): Prisma.OrderWhereInput => {
  const and: Prisma.OrderWhereInput[] = [];
  const oneOf = <T extends Record<string, string>>(values: T, raw: string) => {
    if (!Object.values(values).includes(raw)) badRequest(`Unknown filter value "${raw}"`);
    return raw as T[keyof T];
  };

  if (filters.searchTerm) {
    const contains = filters.searchTerm.trim();
    and.push({
      OR: [
        { orderNumber: { contains, mode: 'insensitive' } },
        { customerName: { contains, mode: 'insensitive' } },
        { customerEmail: { contains, mode: 'insensitive' } },
        { shippingPhone: { contains } },
      ],
    });
  }
  if (filters.status) and.push({ status: oneOf(OrderStatus, filters.status) });
  if (filters.paymentStatus) {
    and.push({ paymentStatus: oneOf(PaymentStatus, filters.paymentStatus) });
  }
  if (filters.paymentMethod) {
    and.push({ paymentMethod: oneOf(PaymentMethod, filters.paymentMethod) });
  }
  if (filters.userId) and.push({ userId: filters.userId });
  if (filters.needsAttention === 'true') and.push({ needsAttention: { not: null } });

  return and.length ? { AND: and } : {};
};

const list = async (where: Prisma.OrderWhereInput, options: PaginationOptions) => {
  const { page, limit, skip, sort, order } = calculatePagination(options);
  const sortField = ['createdAt', 'total', 'orderNumber'].includes(sort) ? sort : 'createdAt';

  const [orders, total] = await Promise.all([
    prisma.order.findMany({
      where,
      skip,
      take: Math.min(limit, 100),
      orderBy: { [sortField]: order === 'asc' ? 'asc' : 'desc' },
      include: { items: true },
    }),
    prisma.order.count({ where }),
  ]);

  return { meta: { page, limit, total, totalPage: Math.ceil(total / limit) || 1 }, data: orders };
};

const GetMyOrders = async (userId: string, options: PaginationOptions) => {
  const result = await list({ userId }, options);
  return {
    ...result,
    data: result.data.map(
      ({ needsAttention: _a, idempotencyKey: _k, requestHash: _h, ...order }) => order,
    ),
  };
};

const GetMyOrder = async (userId: string, id: string) =>
  forCustomer(await findOwnDetail(userId, id));

const GetAllOrders = async (filters: OrderFilters, options: PaginationOptions) =>
  list(buildWhere(filters), options);

const GetOrderStats = async () => {
  const [byStatus, byPayment, needsAttention] = await Promise.all([
    prisma.order.groupBy({ by: ['status'], _count: { _all: true } }),
    prisma.order.groupBy({ by: ['paymentStatus'], _count: { _all: true } }),
    prisma.order.count({ where: { needsAttention: { not: null } } }),
  ]);

  return {
    byStatus: Object.fromEntries(byStatus.map((r) => [r.status, r._count._all])),
    byPaymentStatus: Object.fromEntries(byPayment.map((r) => [r.paymentStatus, r._count._all])),
    needsAttention,
  };
};

const GetSingleOrder = async (id: string) => forAdmin(await findDetail(id));

// ---------------------------------------------------------------------------
// Changing
// ---------------------------------------------------------------------------

// Never cancel an online order that was in fact paid: ask the gateway first.
const settleBeforeCancel = async (order: OrderDetail) => {
  if (!isUnpaidOnline(order)) return;
  try {
    await PaymentService.syncOrder(order.id);
  } catch {
    // Gateway unreachable: a late payment is flagged for refund when it is found.
  }
};

const CancelMyOrder = async (userId: string, id: string, reason?: string) => {
  const order = await findOwnDetail(userId, id);
  await settleBeforeCancel(order);

  await prisma.$transaction(async (tx) => {
    const locked = await lockOrder(tx, id);
    if (!CUSTOMER_CANCELLABLE.includes(locked.status)) {
      conflict('This order can no longer be cancelled');
    }
    await cancelOrder(tx, locked, {
      actor: 'CUSTOMER',
      reason: reason?.trim() || 'Cancelled by customer',
      userId,
    });
  }, TRANSACTION_OPTIONS);

  invalidateAnnouncements();
  void notifyOrder(id, 'ORDER_CANCELLED');
  return GetMyOrder(userId, id);
};

const UpdateOrderStatus = async (id: string, payload: UpdateStatusPayload, adminId: string) => {
  const order = await findDetail(id);
  if (payload.status === OrderStatus.CANCELLED) await settleBeforeCancel(order);

  await prisma.$transaction(async (tx) => {
    const locked = await lockOrder(tx, id);
    if (!TRANSITIONS[locked.status].includes(payload.status)) {
      conflict(`An order cannot move from ${locked.status} to ${payload.status}`);
    }

    if (payload.status === OrderStatus.CANCELLED) {
      await cancelOrder(tx, locked, {
        actor: 'ADMIN',
        reason: payload.note || 'Cancelled by store',
        userId: adminId,
      });
      return;
    }

    if (isUnpaidOnline(locked)) conflict('This online order has not been paid yet');

    if (payload.status === OrderStatus.RETURNED) {
      await releaseStock(tx, locked, {
        type: StockMovementType.RETURN,
        note: payload.note || 'Order returned',
        userId: adminId,
        restock: payload.restock ?? true,
      });
    }

    await tx.order.update({
      where: { id },
      data: {
        status: payload.status,
        ...(payload.status === OrderStatus.RETURNED &&
        (locked.paymentStatus === PaymentStatus.PAID ||
          locked.paymentStatus === PaymentStatus.PARTIALLY_REFUNDED)
          ? { needsAttention: 'Paid order was returned: refund the customer' }
          : {}),
      },
    });
    await addHistory(tx, id, payload.note || `Status changed to ${payload.status}`, adminId);
  }, TRANSACTION_OPTIONS);

  invalidateAnnouncements();
  void notifyOrder(
    id,
    payload.status === OrderStatus.CANCELLED ? 'ORDER_CANCELLED' : `STATUS:${payload.status}`,
  );
  return GetSingleOrder(id);
};

// Cash collected for a cash-on-delivery order.
const MarkOrderPaid = async (id: string, adminId: string, note?: string) => {
  await findDetail(id);

  await prisma.$transaction(async (tx) => {
    const locked = await lockOrder(tx, id);
    if (
      locked.paymentMethod !== PaymentMethod.COD ||
      locked.paymentStatus !== PaymentStatus.PENDING ||
      locked.status === OrderStatus.CANCELLED ||
      locked.status === OrderStatus.RETURNED
    ) {
      conflict('Only an open, unpaid cash-on-delivery order can be marked as paid');
    }
    await tx.order.update({
      where: { id },
      data: { paymentStatus: PaymentStatus.PAID, paidAt: new Date() },
    });
    await addHistory(tx, id, note || 'Cash payment received', adminId);
  }, TRANSACTION_OPTIONS);

  void notifyOrder(id, 'PAYMENT_SUCCESS');
  return GetSingleOrder(id);
};

/** Records money returned to the customer outside this system (EPS has no refund API). */
const RefundOrder = async (id: string, payload: RefundPayload, adminId: string) => {
  await findDetail(id);

  const refund = await prisma.$transaction(async (tx) => {
    await lockOrder(tx, id);
    const order = await tx.order.findUniqueOrThrow({ where: { id }, include: detailInclude });
    const refundable = refundableMinor(order);
    const amount = toMinor(payload.amount);

    if (!refundable) conflict('There is no received payment left to refund');
    if (amount <= 0 || amount > refundable) {
      badRequest(`Refund amount cannot exceed ${formatTaka(fromMinor(refundable))}`);
    }

    const created = await tx.refund.create({
      data: {
        orderId: id,
        amount: fromMinor(amount),
        reason: payload.reason,
        reference: payload.reference,
        createdById: adminId,
      },
    });
    // What the store still holds once this refund is made. Returning only a
    // duplicate payment leaves the order fully paid.
    const kept = refundable - amount;
    const total = toMinor(order.total);
    await tx.order.update({
      where: { id },
      data: {
        refundedAmount: fromMinor(toMinor(order.refundedAmount) + amount),
        paymentStatus:
          kept === 0
            ? PaymentStatus.REFUNDED
            : kept >= total
              ? PaymentStatus.PAID
              : PaymentStatus.PARTIALLY_REFUNDED,
        ...(kept === 0 || (kept === total && order.status !== OrderStatus.CANCELLED)
          ? { needsAttention: null }
          : {}),
      },
    });
    await addHistory(tx, id, `Refund recorded: ${formatTaka(fromMinor(amount))}`, adminId);
    return created;
  }, TRANSACTION_OPTIONS);

  void notifyOrder(id, `REFUND:${refund.id}`);
  return GetSingleOrder(id);
};

export const OrderService = {
  CreateOrder,
  GetMyOrders,
  GetMyOrder,
  CancelMyOrder,
  GetAllOrders,
  GetOrderStats,
  GetSingleOrder,
  UpdateOrderStatus,
  MarkOrderPaid,
  RefundOrder,
};

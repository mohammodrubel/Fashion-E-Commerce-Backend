/**
 * State changes shared by order and payment flows. Every function runs inside a
 * transaction. Lock order: order row first, then product rows, then variants.
 */
import {
  OrderStatus,
  PaymentStatus,
  PaymentTransactionStatus,
  Prisma,
  RedemptionStatus,
  StockMovementType,
} from '@prisma/client';

export type Tx = Prisma.TransactionClient;

export const TRANSACTION_OPTIONS = { timeout: 20000, maxWait: 10000 };

/** Takes a row lock, then returns the order as committed by whoever held it. */
export const lockOrder = async (tx: Tx, id: string) => {
  await tx.order.updateMany({ where: { id }, data: { updatedAt: new Date() } });
  return tx.order.findUniqueOrThrow({
    where: { id },
    include: { items: true, redemption: true },
  });
};

export type LockedOrder = Awaited<ReturnType<typeof lockOrder>>;

export type StockLine = {
  productId: string | null;
  variantId: string | null;
  quantity: number;
  name: string;
};

// A zero decrement is a no-op write that locks the row and reads its live value.
const lockProducts = async (tx: Tx, ids: string[]) => {
  const stock = new Map<string, number>();
  for (const id of [...new Set(ids)].sort()) {
    const exists = await tx.product.findUnique({ where: { id }, select: { id: true } });
    if (!exists) continue;
    const row = await tx.product.update({
      where: { id },
      data: { stockQuantity: { increment: 0 } },
      select: { stockQuantity: true },
    });
    stock.set(id, row.stockQuantity);
  }
  return stock;
};

const lockVariants = async (tx: Tx, ids: string[]) => {
  const stock = new Map<string, number>();
  for (const id of [...new Set(ids)].sort()) {
    const exists = await tx.productVariant.findUnique({ where: { id }, select: { id: true } });
    if (!exists) continue;
    const row = await tx.productVariant.update({
      where: { id },
      data: { stock: { increment: 0 } },
      select: { stock: true },
    });
    stock.set(id, row.stock);
  }
  return stock;
};

/**
 * Takes stock for every line, or for none. Variant products draw from the
 * variant (the product-level counter follows as far as it can); simple products
 * draw from Product.stockQuantity.
 */
export const holdStock = async (
  tx: Tx,
  lines: StockLine[],
  context: { orderId: string; userId?: string | null },
) => {
  const productStock = await lockProducts(
    tx,
    lines.flatMap((l) => (l.productId ? [l.productId] : [])),
  );
  const variantStock = await lockVariants(
    tx,
    lines.flatMap((l) => (l.variantId ? [l.variantId] : [])),
  );

  // Check everything before writing anything.
  const wanted = new Map<string, number>();
  for (const line of lines) {
    const key = line.variantId ?? line.productId;
    const stock = line.variantId
      ? variantStock.get(line.variantId)
      : line.productId
        ? productStock.get(line.productId)
        : undefined;
    const total = (wanted.get(key ?? '') ?? 0) + line.quantity;
    wanted.set(key ?? '', total);

    if (stock === undefined || stock < total) {
      return {
        ok: false as const,
        message:
          stock && stock > 0
            ? `Only ${stock} of "${line.name}" left in stock`
            : `"${line.name}" is out of stock`,
      };
    }
  }

  const productStockDeducted: number[] = [];
  for (const line of lines) {
    let deducted = line.quantity;

    if (line.variantId) {
      await tx.productVariant.update({
        where: { id: line.variantId },
        data: { stock: { decrement: line.quantity } },
      });
      const available = Math.max(productStock.get(line.productId!) ?? 0, 0);
      deducted = Math.min(available, line.quantity);
    }
    if (deducted > 0) {
      await tx.product.update({
        where: { id: line.productId! },
        data: { stockQuantity: { decrement: deducted } },
      });
      productStock.set(line.productId!, productStock.get(line.productId!)! - deducted);
    }
    productStockDeducted.push(deducted);

    await tx.stockMovement.create({
      data: {
        variantId: line.variantId,
        productId: line.productId,
        orderId: context.orderId,
        userId: context.userId,
        type: StockMovementType.SALE,
        quantity: -line.quantity,
        note: 'Reserved for order',
      },
    });
  }

  return { ok: true as const, productStockDeducted };
};

/** Gives an order's stock back. Safe to call repeatedly: restores at most once. */
export const releaseStock = async (
  tx: Tx,
  order: LockedOrder,
  options: { type: StockMovementType; note: string; userId?: string | null; restock?: boolean },
) => {
  const claimed = await tx.order.updateMany({
    where: { id: order.id, stockHeld: true },
    data: { stockHeld: false },
  });
  if (!claimed.count || options.restock === false) return;

  const products = await lockProducts(
    tx,
    order.items.flatMap((i) => (i.productId ? [i.productId] : [])),
  );
  const variants = await lockVariants(
    tx,
    order.items.flatMap((i) => (i.variantId ? [i.variantId] : [])),
  );

  for (const item of order.items) {
    // Products or variants deleted since the sale have nothing to restore to.
    if (item.variantId && variants.has(item.variantId)) {
      await tx.productVariant.update({
        where: { id: item.variantId },
        data: { stock: { increment: item.quantity } },
      });
    }
    if (item.productId && products.has(item.productId) && item.productStockDeducted > 0) {
      await tx.product.update({
        where: { id: item.productId },
        data: { stockQuantity: { increment: item.productStockDeducted } },
      });
    }
    await tx.stockMovement.create({
      data: {
        variantId: item.variantId,
        productId: item.productId,
        orderId: order.id,
        userId: options.userId,
        type: options.type,
        quantity: item.quantity,
        note: options.note,
      },
    });
  }
};

export const redeemCoupon = async (tx: Tx, orderId: string) => {
  await tx.couponRedemption.updateMany({
    where: { orderId, status: { not: RedemptionStatus.REDEEMED } },
    data: { status: RedemptionStatus.REDEEMED, redeemedAt: new Date() },
  });
};

export const releaseCoupon = async (tx: Tx, orderId: string) => {
  await tx.couponRedemption.updateMany({
    where: { orderId, status: { not: RedemptionStatus.RELEASED } },
    data: { status: RedemptionStatus.RELEASED, redeemedAt: null },
  });
};

export const addHistory = async (
  tx: Tx,
  orderId: string,
  note: string,
  changedById?: string | null,
) => {
  const order = await tx.order.findUniqueOrThrow({
    where: { id: orderId },
    select: { status: true, paymentStatus: true },
  });
  await tx.orderStatusHistory.create({
    data: { orderId, ...order, note, changedById },
  });
};

export const SYSTEM_ACTOR = 'SYSTEM';

/** Cancels a locked order: returns stock and coupon use, flags money to refund. */
export const cancelOrder = async (
  tx: Tx,
  order: LockedOrder,
  options: { actor: 'CUSTOMER' | 'ADMIN' | 'SYSTEM'; reason: string; userId?: string | null },
) => {
  const paid =
    order.paymentStatus === PaymentStatus.PAID ||
    order.paymentStatus === PaymentStatus.PARTIALLY_REFUNDED;

  await releaseStock(tx, order, {
    type: StockMovementType.CANCELLATION,
    note: options.reason,
    userId: options.userId,
  });
  await releaseCoupon(tx, order.id);

  if (!paid) {
    await tx.paymentTransaction.updateMany({
      where: {
        orderId: order.id,
        status: { in: [PaymentTransactionStatus.INITIATED, PaymentTransactionStatus.PENDING] },
      },
      data: {
        status:
          options.actor === SYSTEM_ACTOR
            ? PaymentTransactionStatus.EXPIRED
            : PaymentTransactionStatus.CANCELLED,
      },
    });
  }

  await tx.order.update({
    where: { id: order.id },
    data: {
      status: OrderStatus.CANCELLED,
      paymentStatus:
        order.paymentStatus === PaymentStatus.PENDING ||
        order.paymentStatus === PaymentStatus.FAILED
          ? PaymentStatus.CANCELLED
          : order.paymentStatus,
      cancelledAt: new Date(),
      cancelledBy: options.actor,
      cancelReason: options.reason,
      expiresAt: null,
      ...(paid ? { needsAttention: 'Paid order was cancelled: refund the customer' } : {}),
    },
  });
  await addHistory(tx, order.id, options.reason, options.userId);
};

import { Coupon, Prisma, ProductStatus } from '@prisma/client';
import prisma from '../../utils/prisma';
import { calculateTotals, priceUnit } from '../../utils/pricing';
import { fromMinor, toMinor } from '../../utils/money';
import { findUsableCoupon, normalizeCode } from '../coupon/coupon.service';

export type CartItemInput = {
  productId: string;
  variantId?: string;
  sizeId?: string;
  colorId?: string;
  quantity: number;
};

export type QuoteInput = {
  items: CartItemInput[];
  couponCode?: string;
  shippingMethodId?: string;
};

const productInclude = {
  images: { orderBy: { sortOrder: 'asc' as const }, take: 1 },
  variants: { include: { size: true, color: true } },
};

type CartProduct = Prisma.ProductGetPayload<{ include: typeof productInclude }>;

export type CartLine = {
  // Echo of what the client sent, so it can match lines back to its cart.
  input: CartItemInput;
  productId: string;
  categoryId: string;
  variantId: string | null;
  name: string;
  slug: string;
  image: string | null;
  sizeName: string;
  colorName: string;
  sku: string;
  quantity: number;
  stock: number;
  originalUnitMinor: number;
  unitDiscountMinor: number;
  error: string | null;
};

const resolveLine = (
  input: CartItemInput,
  product: CartProduct | undefined,
  now: Date,
): CartLine => {
  const line: CartLine = {
    input,
    productId: input.productId,
    categoryId: product?.categoryId ?? '',
    variantId: null,
    name: product?.name ?? 'Unavailable product',
    slug: product?.slug ?? '',
    image: product?.images[0]?.url ?? null,
    sizeName: '',
    colorName: '',
    sku: product?.sku ?? '',
    quantity: input.quantity,
    stock: 0,
    originalUnitMinor: 0,
    unitDiscountMinor: 0,
    error: null,
  };
  const fail = (error: string) => ({ ...line, error });

  if (!product || product.status !== ProductStatus.ACTIVE) {
    return fail('This product is no longer available');
  }

  let basePrice: Prisma.Decimal = product.regularPrice;

  if (product.variants.length) {
    const active = product.variants.filter((v) => v.isActive);
    const matches = input.variantId
      ? active.filter((v) => v.id === input.variantId)
      : active.filter(
          (v) => v.sizeId === input.sizeId && (!input.colorId || v.colorId === input.colorId),
        );
    // Without a colour the choice must be unambiguous.
    if (matches.length !== 1) return fail('Select an available size and color');

    const variant = matches[0];
    basePrice = variant.price;
    line.variantId = variant.id;
    line.sizeName = variant.size.name;
    line.colorName = variant.color.name;
    line.sku = variant.sku;
    line.stock = variant.stock;
  } else {
    if (input.variantId || input.sizeId) return fail('The selected option is no longer available');
    line.stock = product.stockQuantity;
  }

  const price = priceUnit(basePrice, product, now);
  line.originalUnitMinor = price.originalMinor;
  line.unitDiscountMinor = price.discountMinor;

  if (line.stock <= 0) line.error = 'Out of stock';
  else if (line.quantity > line.stock) line.error = `Only ${line.stock} left in stock`;

  return line;
};

const resolveLines = async (
  db: Prisma.TransactionClient,
  items: CartItemInput[],
  now: Date,
) => {
  const products = await db.product.findMany({
    where: { id: { in: [...new Set(items.map((i) => i.productId))] } },
    include: productInclude,
  });
  const byId = new Map(products.map((p) => [p.id, p]));

  // Two cart rows for the same item are one line, so stock is checked on the sum.
  const merged = new Map<string, CartLine>();
  for (const item of items) {
    const line = resolveLine(item, byId.get(item.productId), now);
    const key = line.variantId
      ? `v:${line.variantId}`
      : `p:${line.productId}:${item.sizeId ?? ''}:${item.colorId ?? ''}`;
    const existing = merged.get(key);
    if (existing) {
      const quantity = existing.quantity + line.quantity;
      merged.set(key, {
        ...resolveLine({ ...existing.input, quantity }, byId.get(item.productId), now),
        input: existing.input,
      });
    } else {
      merged.set(key, line);
    }
  }

  return [...merged.values()];
};

/** Prices a cart from database values only. Shared by quotes and order creation. */
export const buildQuote = async (
  db: Prisma.TransactionClient,
  input: QuoteInput,
  userId?: string,
  now: Date = new Date(),
) => {
  const lines = await resolveLines(db, input.items, now);
  const available = lines.filter((line) => !line.error);

  const methods = await db.shippingMethod.findMany({
    where: { isActive: true },
    orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
  });
  const shipping = input.shippingMethodId
    ? methods.find((m) => m.id === input.shippingMethodId)
    : methods[0];

  let shippingError: string | null = null;
  if (!methods.length) shippingError = 'No delivery options are available yet';
  else if (!shipping) shippingError = 'Select an available delivery option';

  let coupon: Coupon | null = null;
  let couponError: string | null = null;
  const requestedCode = input.couponCode?.trim() ? normalizeCode(input.couponCode) : null;

  if (requestedCode) {
    ({ coupon, error: couponError } = await findUsableCoupon(db, requestedCode, userId));
  }

  const totals = calculateTotals(
    available,
    coupon,
    available.length && shipping ? toMinor(shipping.price) : 0,
  );
  couponError = couponError ?? totals.couponError;

  return {
    lines,
    available,
    methods,
    shipping: shipping ?? null,
    shippingError,
    requestedCode,
    coupon: couponError ? null : coupon,
    couponError,
    totals,
  };
};

export type Quote = Awaited<ReturnType<typeof buildQuote>>;

const presentQuote = (quote: Quote) => {
  const { totals, available } = quote;
  const lineIndex = new Map(available.map((line, index) => [line, index]));
  const errors = [
    ...quote.lines.filter((l) => l.error).map((l) => `${l.name}: ${l.error}`),
    ...(quote.shippingError ? [quote.shippingError] : []),
  ];

  return {
    items: quote.lines.map((line) => {
      const index = lineIndex.get(line);
      const unitMinor = line.originalUnitMinor - line.unitDiscountMinor;
      return {
        ...line.input,
        variantId: line.variantId,
        quantity: line.quantity,
        name: line.name,
        slug: line.slug,
        image: line.image,
        sizeName: line.sizeName,
        colorName: line.colorName,
        stock: line.stock,
        originalUnitPrice: fromMinor(line.originalUnitMinor),
        productDiscount: fromMinor(line.unitDiscountMinor),
        unitPrice: fromMinor(unitMinor),
        lineTotal: fromMinor(unitMinor * line.quantity),
        couponDiscount:
          index === undefined ? 0 : fromMinor(totals.lineCouponDiscounts[index]),
        error: line.error,
      };
    }),
    summary: {
      originalSubtotal: fromMinor(totals.originalSubtotal),
      productDiscount: fromMinor(totals.productDiscount),
      subtotal: fromMinor(totals.subtotal),
      eligibleSubtotal: fromMinor(totals.eligibleSubtotal),
      couponDiscount: fromMinor(totals.couponDiscount),
      shippingCost: fromMinor(totals.shippingCost),
      shippingDiscount: fromMinor(totals.shippingDiscount),
      total: fromMinor(totals.total),
    },
    coupon: quote.requestedCode
      ? {
          code: quote.requestedCode,
          title: quote.coupon?.title ?? null,
          applied: Boolean(quote.coupon),
          message: quote.couponError ?? 'Coupon applied',
        }
      : null,
    shippingMethods: quote.methods.map((m) => ({
      id: m.id,
      name: m.name,
      zone: m.zone,
      price: Number(m.price),
      estimatedDays: m.estimatedDays,
    })),
    shippingMethodId: quote.shipping?.id ?? null,
    valid: errors.length === 0,
    errors,
  };
};

const GetQuote = async (input: QuoteInput, userId?: string) =>
  presentQuote(await buildQuote(prisma, input, userId));

export const CheckoutService = { GetQuote };

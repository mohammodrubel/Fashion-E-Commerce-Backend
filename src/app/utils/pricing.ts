/**
 * The single place where prices, product discounts and coupons are calculated.
 *
 * Policy:
 * 1. Unit base price = variant price, or the product's regular price when it
 *    has no variants. Stored prices are never modified.
 * 2. The product discount is applied first, per unit, only inside its date
 *    window, and can never exceed the base price.
 * 3. At most one coupon applies. It is calculated on the discounted prices of
 *    eligible lines only (included products/categories minus excluded ones).
 * 4. The minimum purchase amount is checked against that eligible subtotal.
 * 5. The coupon is capped by its maximum discount and by the eligible subtotal.
 * 6. Free shipping, when the coupon has it, removes the shipping charge.
 *    total = subtotal - couponDiscount + shipping - shippingDiscount
 */
import { fromMinor, MoneyInput, percentOf, toMinor } from './money';

export type DiscountKind = 'PERCENTAGE' | 'FIXED';

export type ProductDiscountConfig = {
  discountEnabled?: boolean | null;
  discountType?: DiscountKind | null;
  discountValue?: MoneyInput;
  discountStartsAt?: Date | null;
  discountEndsAt?: Date | null;
};

export const isDiscountActive = (
  config: ProductDiscountConfig,
  now: Date = new Date(),
): boolean =>
  Boolean(config.discountEnabled) &&
  Boolean(config.discountType) &&
  toMinor(config.discountValue) > 0 &&
  (!config.discountStartsAt || config.discountStartsAt <= now) &&
  (!config.discountEndsAt || config.discountEndsAt > now);

export const priceUnit = (
  base: MoneyInput,
  config: ProductDiscountConfig,
  now: Date = new Date(),
) => {
  const originalMinor = toMinor(base);
  let discountMinor = 0;

  if (isDiscountActive(config, now)) {
    discountMinor =
      config.discountType === 'PERCENTAGE'
        ? percentOf(originalMinor, config.discountValue)
        : toMinor(config.discountValue);
    discountMinor = Math.min(Math.max(discountMinor, 0), originalMinor);
  }

  return {
    originalMinor,
    discountMinor,
    finalMinor: originalMinor - discountMinor,
  };
};

// Shape sent to the storefront next to each product and variant.
export const describePrice = (
  base: MoneyInput,
  config: ProductDiscountConfig,
  now: Date = new Date(),
) => {
  const { originalMinor, discountMinor, finalMinor } = priceUnit(base, config, now);
  const hasDiscount = discountMinor > 0;

  return {
    regularPrice: fromMinor(originalMinor),
    finalPrice: fromMinor(finalMinor),
    discountAmount: fromMinor(discountMinor),
    discountPercent: hasDiscount ? Math.round((discountMinor / originalMinor) * 100) : 0,
    hasDiscount,
    discountType: hasDiscount ? config.discountType! : null,
    discountValue: hasDiscount ? Number(config.discountValue) : null,
    discountEndsAt: hasDiscount ? (config.discountEndsAt ?? null) : null,
  };
};

type CatalogProduct = ProductDiscountConfig & {
  regularPrice: MoneyInput;
  stockQuantity: number;
  variants: { price: MoneyInput; stock: number; isActive: boolean }[];
};

/**
 * What a listing shows for a product. With variants, the price is the cheapest
 * active variant and the stock is the sum of active variants; otherwise the
 * product's own price and stock.
 */
export const summarizeProduct = (product: CatalogProduct, now: Date = new Date()) => {
  const hasVariants = product.variants.length > 0;
  const active = product.variants.filter((v) => v.isActive);
  const prices = active.length
    ? active.map((v) => toMinor(v.price))
    : [toMinor(product.regularPrice)];
  const lowest = Math.min(...prices);

  return {
    pricing: describePrice(fromMinor(lowest), product, now),
    priceVaries: prices.some((price) => price !== lowest),
    availableStock: hasVariants
      ? active.reduce((sum, v) => sum + Math.max(v.stock, 0), 0)
      : Math.max(product.stockQuantity, 0),
  };
};

export type CouponRule = {
  discountType: DiscountKind;
  discountValue: MoneyInput;
  minPurchaseAmount?: MoneyInput;
  maxDiscountAmount?: MoneyInput;
  applicableProductIds: string[];
  applicableCategoryIds: string[];
  excludedProductIds: string[];
  excludedCategoryIds: string[];
  freeShipping: boolean;
};

export type PricedLine = {
  productId: string;
  categoryId: string;
  quantity: number;
  originalUnitMinor: number;
  unitDiscountMinor: number;
};

// Exclusions win. With no inclusion list at all, every product is included.
export const isLineEligible = (
  rule: CouponRule,
  line: Pick<PricedLine, 'productId' | 'categoryId'>,
): boolean => {
  if (rule.excludedProductIds.includes(line.productId)) return false;
  if (rule.excludedCategoryIds.includes(line.categoryId)) return false;
  if (!rule.applicableProductIds.length && !rule.applicableCategoryIds.length) return true;
  return (
    rule.applicableProductIds.includes(line.productId) ||
    rule.applicableCategoryIds.includes(line.categoryId)
  );
};

// Splits a discount over lines in proportion to their value; the paisa lost to
// rounding go to the largest remainders so the parts always add up exactly.
const allocate = (amount: number, weights: number[]): number[] => {
  const totalWeight = weights.reduce((sum, w) => sum + w, 0);
  if (!amount || !totalWeight) return weights.map(() => 0);

  const exact = weights.map((w) => (amount * w) / totalWeight);
  const parts = exact.map(Math.floor);
  let left = amount - parts.reduce((sum, p) => sum + p, 0);

  exact
    .map((value, index) => ({ index, remainder: value - parts[index] }))
    .sort((a, b) => b.remainder - a.remainder)
    .forEach(({ index }) => {
      if (left > 0 && parts[index] < weights[index]) {
        parts[index] += 1;
        left -= 1;
      }
    });

  return parts;
};

export const calculateTotals = (
  lines: PricedLine[],
  coupon: CouponRule | null,
  shippingMinor: number,
) => {
  const lineTotals = lines.map(
    (l) => (l.originalUnitMinor - l.unitDiscountMinor) * l.quantity,
  );
  const originalSubtotal = lines.reduce((s, l) => s + l.originalUnitMinor * l.quantity, 0);
  const productDiscount = lines.reduce((s, l) => s + l.unitDiscountMinor * l.quantity, 0);
  const subtotal = originalSubtotal - productDiscount;

  let couponDiscount = 0;
  let eligibleSubtotal = 0;
  let shippingDiscount = 0;
  let couponError: string | null = null;
  let lineCouponDiscounts = lines.map(() => 0);

  if (coupon) {
    const eligible = lines.map((line) => isLineEligible(coupon, line));
    const weights = lineTotals.map((total, i) => (eligible[i] ? total : 0));
    eligibleSubtotal = weights.reduce((s, w) => s + w, 0);
    const minPurchase = toMinor(coupon.minPurchaseAmount);

    if (!eligible.some(Boolean)) {
      couponError = 'This coupon does not apply to any item in your cart';
    } else if (eligibleSubtotal < minPurchase) {
      couponError = `Add ৳${fromMinor(minPurchase - eligibleSubtotal).toFixed(2)} more of eligible items to use this coupon (minimum ৳${fromMinor(minPurchase).toFixed(2)})`;
    } else {
      couponDiscount =
        coupon.discountType === 'PERCENTAGE'
          ? percentOf(eligibleSubtotal, coupon.discountValue)
          : toMinor(coupon.discountValue);
      const cap = toMinor(coupon.maxDiscountAmount);
      if (cap > 0) couponDiscount = Math.min(couponDiscount, cap);
      couponDiscount = Math.min(Math.max(couponDiscount, 0), eligibleSubtotal);
      lineCouponDiscounts = allocate(couponDiscount, weights);
      if (coupon.freeShipping) shippingDiscount = shippingMinor;
    }
  }

  return {
    originalSubtotal,
    productDiscount,
    subtotal,
    eligibleSubtotal,
    couponDiscount,
    shippingCost: shippingMinor,
    shippingDiscount,
    total: subtotal - couponDiscount + shippingMinor - shippingDiscount,
    lineCouponDiscounts,
    couponError,
  };
};

import { DiscountType } from '@prisma/client';

export type CouponPayload = {
  code: string;
  title: string;
  description?: string | null;
  discountType: DiscountType;
  discountValue: number;
  minPurchaseAmount?: number;
  maxDiscountAmount?: number | null;
  startsAt: string;
  expiresAt: string;
  totalUsageLimit?: number | null;
  perCustomerLimit?: number | null;
  applicableProductIds?: string[];
  applicableCategoryIds?: string[];
  excludedProductIds?: string[];
  excludedCategoryIds?: string[];
  freeShipping?: boolean;
  isActive?: boolean;
};

export type UpdateCouponPayload = Partial<CouponPayload>;

export type CouponFilters = {
  searchTerm?: string;
  status?: string; // active | inactive
  expiry?: string; // current | expired | scheduled
};

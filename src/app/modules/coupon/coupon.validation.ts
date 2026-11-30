import { z } from 'zod';

const code = z
  .string({ required_error: 'Coupon code is required' })
  .trim()
  .regex(/^[A-Za-z0-9_-]{3,40}$/, 'Code must be 3-40 letters, numbers, "-" or "_"');

const money = (label: string) =>
  z
    .number({
      required_error: `${label} is required`,
      invalid_type_error: `${label} must be a number`,
    })
    .min(0, `${label} cannot be negative`)
    .max(100000000, `${label} is too large`);

const limit = (label: string) =>
  z
    .number({ invalid_type_error: `${label} must be a number` })
    .int(`${label} must be a whole number`)
    .min(1, `${label} must be at least 1`)
    .nullable()
    .optional();

const date = (label: string) =>
  z
    .string({ required_error: `${label} is required` })
    .refine((val) => !Number.isNaN(Date.parse(val)), `${label} is invalid`);

const ids = z.array(z.string().min(1)).max(500).optional();

const shape = {
  code,
  title: z
    .string({ required_error: 'Title is required' })
    .trim()
    .min(2, 'Title must be at least 2 characters')
    .max(120, 'Title must be at most 120 characters'),
  description: z.string().max(500, 'Description must be at most 500 characters').nullable().optional(),
  discountType: z.enum(['PERCENTAGE', 'FIXED'], {
    required_error: 'Discount type is required',
  }),
  discountValue: money('Discount value'),
  minPurchaseAmount: money('Minimum purchase amount').optional(),
  maxDiscountAmount: money('Maximum discount amount').nullable().optional(),
  startsAt: date('Start date'),
  expiresAt: date('Expiration date'),
  totalUsageLimit: limit('Total usage limit'),
  perCustomerLimit: limit('Per-customer limit'),
  applicableProductIds: ids,
  applicableCategoryIds: ids,
  excludedProductIds: ids,
  excludedCategoryIds: ids,
  freeShipping: z.boolean().optional(),
  isActive: z.boolean().optional(),
};

const CreateCouponSchema = z.object({ body: z.object(shape) });

const UpdateCouponSchema = z.object({ body: z.object(shape).partial() });

const UpdateCouponStatusSchema = z.object({
  body: z.object({ isActive: z.boolean({ required_error: 'isActive is required' }) }),
});

const CouponValidation = {
  CreateCouponSchema,
  UpdateCouponSchema,
  UpdateCouponStatusSchema,
};

export default CouponValidation;

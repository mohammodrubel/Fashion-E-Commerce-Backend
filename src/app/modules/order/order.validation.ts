import { z } from 'zod';
import { cartItems } from '../checkout/checkout.validation';

const text = (label: string, min: number, max: number) =>
  z
    .string({ required_error: `${label} is required` })
    .trim()
    .min(min, `${label} must be at least ${min} characters`)
    .max(max, `${label} must be at most ${max} characters`);

const CreateOrderSchema = z.object({
  body: z.object({
    items: cartItems,
    couponCode: z.string().max(40).optional(),
    shippingMethodId: z.string({ required_error: 'Select a delivery option' }).min(1),
    paymentMethod: z.enum(['COD', 'EPS'], { required_error: 'Select a payment method' }),
    shipping: z.object(
      {
        fullName: text('Full name', 2, 150),
        phone: z
          .string({ required_error: 'Phone is required' })
          .trim()
          .regex(/^[0-9+\-\s]{7,20}$/, 'Enter a valid phone number'),
        addressLine: text('Address', 3, 255),
        city: text('City', 2, 100),
        district: z.string().trim().max(100).optional(),
        postalCode: z.string().trim().max(20).optional(),
      },
      { required_error: 'Shipping address is required' },
    ),
    note: z.string().trim().max(500).optional(),
    // Same key on a retried submit returns the first order instead of a copy.
    idempotencyKey: z
      .string({ required_error: 'idempotencyKey is required' })
      .min(8)
      .max(100),
    // The total the customer saw. Only compared, never used as the price.
    expectedTotal: z.number().min(0).optional(),
  }),
});

const CancelOrderSchema = z.object({
  body: z.object({ reason: z.string().trim().max(300).optional() }),
});

const UpdateStatusSchema = z.object({
  body: z.object({
    status: z.enum(
      ['PENDING', 'CONFIRMED', 'PROCESSING', 'SHIPPED', 'DELIVERED', 'CANCELLED', 'RETURNED'],
      { required_error: 'Status is required' },
    ),
    note: z.string().trim().max(300).optional(),
    restock: z.boolean().optional(),
  }),
});

const UpdatePaymentStatusSchema = z.object({
  body: z.object({
    paymentStatus: z.literal('PAID', {
      errorMap: () => ({ message: 'Only "PAID" can be set manually' }),
    }),
    note: z.string().trim().max(300).optional(),
  }),
});

const RefundSchema = z.object({
  body: z.object({
    amount: z
      .number({ required_error: 'Refund amount is required' })
      .positive('Refund amount must be greater than 0'),
    reason: z.string().trim().max(300).optional(),
    reference: z.string().trim().max(100).optional(),
  }),
});

const OrderValidation = {
  CreateOrderSchema,
  CancelOrderSchema,
  UpdateStatusSchema,
  UpdatePaymentStatusSchema,
  RefundSchema,
};

export default OrderValidation;

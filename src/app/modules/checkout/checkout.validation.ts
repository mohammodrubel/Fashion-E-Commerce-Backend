import { z } from 'zod';

export const cartItems = z
  .array(
    z.object({
      productId: z.string({ required_error: 'productId is required' }).min(1),
      variantId: z.string().optional(),
      sizeId: z.string().optional(),
      colorId: z.string().optional(),
      quantity: z
        .number({ invalid_type_error: 'Quantity must be a number' })
        .int('Quantity must be a whole number')
        .min(1, 'Quantity must be at least 1')
        .max(100, 'Quantity cannot exceed 100'),
    }),
    { required_error: 'Cart items are required' },
  )
  .min(1, 'Your cart is empty')
  .max(50, 'Too many items in one order');

const QuoteSchema = z.object({
  body: z.object({
    items: cartItems,
    couponCode: z.string().max(40).optional(),
    shippingMethodId: z.string().optional(),
  }),
});

const CheckoutValidation = { QuoteSchema };

export default CheckoutValidation;

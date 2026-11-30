import { z } from 'zod';

const shape = {
  name: z
    .string({ required_error: 'Name is required' })
    .trim()
    .min(2, 'Name must be at least 2 characters')
    .max(100, 'Name must be at most 100 characters'),
  zone: z
    .string({ required_error: 'Zone is required' })
    .trim()
    .min(2, 'Zone must be at least 2 characters')
    .max(100, 'Zone must be at most 100 characters'),
  price: z
    .number({ required_error: 'Price is required', invalid_type_error: 'Price must be a number' })
    .min(0, 'Price cannot be negative')
    .max(100000, 'Price is too large'),
  estimatedDays: z.string().trim().max(60).nullable().optional(),
  isActive: z.boolean().optional(),
  sortOrder: z.number().int().min(0).optional(),
};

const CreateShippingSchema = z.object({ body: z.object(shape) });

const UpdateShippingSchema = z.object({ body: z.object(shape).partial() });

const ShippingValidation = { CreateShippingSchema, UpdateShippingSchema };

export default ShippingValidation;

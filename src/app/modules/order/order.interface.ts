import { OrderStatus, PaymentMethod } from '@prisma/client';
import { CartItemInput } from '../checkout/checkout.service';

export type CreateOrderPayload = {
  items: CartItemInput[];
  couponCode?: string;
  shippingMethodId: string;
  paymentMethod: PaymentMethod;
  shipping: {
    fullName: string;
    phone: string;
    addressLine: string;
    city: string;
    district?: string;
    postalCode?: string;
  };
  note?: string;
  idempotencyKey: string;
  expectedTotal?: number;
};

export type UpdateStatusPayload = {
  status: OrderStatus;
  note?: string;
  restock?: boolean;
};

export type RefundPayload = {
  amount: number;
  reason?: string;
  reference?: string;
};

export type OrderFilters = {
  searchTerm?: string;
  status?: string;
  paymentStatus?: string;
  paymentMethod?: string;
  userId?: string;
  needsAttention?: string;
};

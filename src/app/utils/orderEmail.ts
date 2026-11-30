import { Order, OrderItem, PaymentTransaction, Refund } from '@prisma/client';
import config from '../config';
import { formatTaka } from './money';

export type EmailOrder = Order & {
  items: OrderItem[];
  transactions: PaymentTransaction[];
  refunds: Refund[];
};

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

const row = (label: string, value: string, strong = false) => `
  <tr>
    <td style="padding:4px 0;color:#555;${strong ? 'font-weight:600;color:#000;' : ''}">${label}</td>
    <td style="padding:4px 0;text-align:right;${strong ? 'font-weight:600;' : ''}">${value}</td>
  </tr>`;

// Subject and intro for an event key such as "PAYMENT_FAILED:<id>".
const describeEvent = (order: EmailOrder, event: string) => {
  const [type, reference] = event.split(':');

  switch (type) {
    case 'ORDER_CONFIRMATION':
      return {
        subject: 'Order confirmation',
        intro: 'Thank you for your order. We have received it.',
      };
    case 'PAYMENT_SUCCESS':
      return {
        subject: 'Payment received',
        intro: 'Your payment was successful and your order is confirmed.',
      };
    case 'PAYMENT_FAILED':
      return {
        subject: 'Payment not completed',
        intro:
          'Your payment was not completed. You can retry from your order page before the order expires.',
      };
    case 'ORDER_CANCELLED':
      return {
        subject: 'Order cancelled',
        intro: `Your order has been cancelled.${order.cancelReason ? ` Reason: ${order.cancelReason}.` : ''}`,
      };
    case 'REFUND': {
      const refund = order.refunds.find((r) => r.id === reference);
      return {
        subject: 'Refund confirmation',
        intro: `A refund of ${formatTaka(refund?.amount)} has been issued for your order.${
          refund?.reference ? ` Reference: ${refund.reference}.` : ''
        }`,
      };
    }
    default:
      return {
        subject: 'Order status update',
        intro: `Your order status is now ${reference ?? order.status}.`,
      };
  }
};

export const buildOrderEmail = (order: EmailOrder, event: string) => {
  const { subject, intro } = describeEvent(order, event);
  const payment =
    order.transactions.find((t) => t.status === 'SUCCESS') ?? order.transactions[0];

  const items = order.items
    .map((item) => {
      const option = [item.sizeName, item.colorName].filter(Boolean).join(' / ');
      const price = Number(item.productDiscount)
        ? `<s style="color:#999;">${formatTaka(item.originalUnitPrice)}</s> ${formatTaka(item.unitPrice)} (-${formatTaka(item.productDiscount)})`
        : formatTaka(item.unitPrice);
      return row(
        `${escapeHtml(item.productName)}${option ? ` (${escapeHtml(option)})` : ''}<br><small>${item.quantity} × ${price}</small>`,
        formatTaka(item.total),
      );
    })
    .join('');

  const summary = [
    row('Original total', formatTaka(order.originalSubtotal)),
    Number(order.productDiscount)
      ? row('Product discount', `-${formatTaka(order.productDiscount)}`)
      : '',
    row('Subtotal', formatTaka(order.subtotal)),
    order.couponCode
      ? row(`Coupon (${escapeHtml(order.couponCode)})`, `-${formatTaka(order.couponDiscount)}`)
      : '',
    row('Shipping', formatTaka(order.shippingCost)),
    Number(order.shippingDiscount)
      ? row('Shipping discount', `-${formatTaka(order.shippingDiscount)}`)
      : '',
    row('Total payable', formatTaka(order.total), true),
    row('Payment method', order.paymentMethod === 'COD' ? 'Cash on Delivery' : 'EPS'),
    row('Payment status', order.paymentStatus),
    payment ? row('Transaction ID', escapeHtml(payment.merchantTransactionId)) : '',
    payment?.gatewayTransactionId
      ? row('EPS transaction ID', escapeHtml(payment.gatewayTransactionId))
      : '',
  ].join('');

  return {
    subject: `${subject} — ${order.orderNumber}`,
    html: `
      <div style="font-family:sans-serif;max-width:560px;margin:0 auto;padding:32px 24px;">
        <h2 style="font-weight:300;margin-bottom:8px;">${subject}</h2>
        <p style="color:#666;">Hello ${escapeHtml(order.customerName)}, ${escapeHtml(intro)}</p>
        <p style="font-size:13px;">Order <strong>${order.orderNumber}</strong></p>
        <table style="width:100%;border-collapse:collapse;font-size:13px;border-top:1px solid #eee;">${items}</table>
        <table style="width:100%;border-collapse:collapse;font-size:13px;border-top:1px solid #eee;margin-top:8px;">${summary}</table>
        <a href="${config.frontend_url}/account/orders/${order.id}"
           style="display:inline-block;margin-top:24px;padding:12px 24px;background:#000;color:#fff;text-decoration:none;font-size:13px;letter-spacing:0.1em;text-transform:uppercase;">
          View Order
        </a>
      </div>
    `,
  };
};

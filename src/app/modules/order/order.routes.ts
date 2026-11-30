import express from 'express';
import validateRequest from '../../middlewares/validateRequest';
import auth from '../../middlewares/auth';
import { Role } from '@prisma/client';
import OrderValidation from './order.validation';
import { OrderController } from './order.controller';
import rateLimit, { MINUTE } from '../../middlewares/rateLimit';

const router = express.Router();

const orderLimit = rateLimit({ windowMs: 10 * MINUTE, max: 20, key: (req) => req.user.id });

router
  .route('/')
  .get(auth(Role.ADMIN), OrderController.GetAllOrders)
  .post(
    auth(),
    orderLimit,
    validateRequest(OrderValidation.CreateOrderSchema),
    OrderController.CreateOrder,
  );

router.route('/stats').get(auth(Role.ADMIN), OrderController.GetOrderStats);

router.route('/my').get(auth(), OrderController.GetMyOrders);

router.route('/my/:id').get(auth(), OrderController.GetMyOrder);

router
  .route('/my/:id/cancel')
  .patch(
    auth(),
    validateRequest(OrderValidation.CancelOrderSchema),
    OrderController.CancelMyOrder,
  );

router.route('/:id').get(auth(Role.ADMIN), OrderController.GetSingleOrder);

router
  .route('/:id/status')
  .patch(
    auth(Role.ADMIN),
    validateRequest(OrderValidation.UpdateStatusSchema),
    OrderController.UpdateOrderStatus,
  );

router
  .route('/:id/payment-status')
  .patch(
    auth(Role.ADMIN),
    validateRequest(OrderValidation.UpdatePaymentStatusSchema),
    OrderController.MarkOrderPaid,
  );

router
  .route('/:id/refund')
  .post(auth(Role.ADMIN), validateRequest(OrderValidation.RefundSchema), OrderController.RefundOrder);

export const OrderRoutes = router;

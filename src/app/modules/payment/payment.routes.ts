import express from 'express';
import auth from '../../middlewares/auth';
import { PaymentController } from './payment.controller';
import rateLimit, { MINUTE } from '../../middlewares/rateLimit';

const router = express.Router();

const callbackLimit = rateLimit({ windowMs: MINUTE, max: 60 });
const customerLimit = rateLimit({ windowMs: 10 * MINUTE, max: 20, key: (req) => req.user.id });

router
  .route('/eps/callback/:merchantTransactionId/:result')
  .get(callbackLimit, PaymentController.EpsCallback)
  .post(callbackLimit, PaymentController.EpsCallback);

router.post('/eps/retry/:orderId', auth(), customerLimit, PaymentController.RetryPayment);

router.post('/eps/verify/:orderId', auth(), customerLimit, PaymentController.VerifyPayment);

export const PaymentRoutes = router;

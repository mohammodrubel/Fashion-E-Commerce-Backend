import express from 'express';
import validateRequest from '../../middlewares/validateRequest';
import optionalAuth from '../../middlewares/optionalAuth';
import CheckoutValidation from './checkout.validation';
import { CheckoutController } from './checkout.controller';
import rateLimit, { MINUTE } from '../../middlewares/rateLimit';

const router = express.Router();

const quoteLimit = rateLimit({ windowMs: MINUTE, max: 240 });
// Tighter for requests carrying a code, to stop codes being guessed.
const couponLimit = rateLimit({
  windowMs: MINUTE,
  max: 60,
  when: (req) => Boolean(req.body?.couponCode),
});

// Guests may price a cart; signed-in customers also get per-customer coupon checks.
router.post(
  '/quote',
  quoteLimit,
  couponLimit,
  optionalAuth,
  validateRequest(CheckoutValidation.QuoteSchema),
  CheckoutController.GetQuote,
);

export const CheckoutRoutes = router;

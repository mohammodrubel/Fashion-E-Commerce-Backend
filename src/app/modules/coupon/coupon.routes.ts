import express from 'express';
import validateRequest from '../../middlewares/validateRequest';
import auth from '../../middlewares/auth';
import { Role } from '@prisma/client';
import CouponValidation from './coupon.validation';
import { CouponController } from './coupon.controller';

const router = express.Router();

router
  .route('/')
  .get(auth(Role.ADMIN), CouponController.GetAllCoupons)
  .post(
    auth(Role.ADMIN),
    validateRequest(CouponValidation.CreateCouponSchema),
    CouponController.CreateCoupon,
  );

// Public: promotional announcements for the storefront topbar.
router.route('/active').get(CouponController.GetAnnouncements);

router.route('/stats').get(auth(Role.ADMIN), CouponController.GetCouponStats);

router
  .route('/:id')
  .get(auth(Role.ADMIN), CouponController.GetSingleCoupon)
  .patch(
    auth(Role.ADMIN),
    validateRequest(CouponValidation.UpdateCouponSchema),
    CouponController.UpdateCoupon,
  )
  .delete(auth(Role.ADMIN), CouponController.DeleteCoupon);

router
  .route('/:id/status')
  .patch(
    auth(Role.ADMIN),
    validateRequest(CouponValidation.UpdateCouponStatusSchema),
    CouponController.SetCouponStatus,
  );

export const CouponRoutes = router;

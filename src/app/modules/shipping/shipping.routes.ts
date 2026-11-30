import express from 'express';
import validateRequest from '../../middlewares/validateRequest';
import auth from '../../middlewares/auth';
import { Role } from '@prisma/client';
import ShippingValidation from './shipping.validation';
import { ShippingController } from './shipping.controller';

const router = express.Router();

router
  .route('/')
  .get(ShippingController.GetActiveShippingMethods)
  .post(
    auth(Role.ADMIN),
    validateRequest(ShippingValidation.CreateShippingSchema),
    ShippingController.CreateShippingMethod,
  );

router.route('/all').get(auth(Role.ADMIN), ShippingController.GetAllShippingMethods);

router
  .route('/:id')
  .patch(
    auth(Role.ADMIN),
    validateRequest(ShippingValidation.UpdateShippingSchema),
    ShippingController.UpdateShippingMethod,
  )
  .delete(auth(Role.ADMIN), ShippingController.DeleteShippingMethod);

export const ShippingRoutes = router;

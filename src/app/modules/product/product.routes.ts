import express from 'express';
import validateRequest from '../../middlewares/validateRequest';
import auth from '../../middlewares/auth';
import { Role } from '@prisma/client';
import { upload } from '../../utils/sendImageToCloudinary';
import ProductValidation from './product.validation';
import { ProductController } from './product.controller';
import optionalAuth from '../../middlewares/optionalAuth';

const router = express.Router();

router
  .route('/')
  .get(optionalAuth, ProductController.GetAllProducts)
  .post(
    auth(Role.ADMIN),
    upload.array('images', 10),
    validateRequest(ProductValidation.CreateProductSchema),
    ProductController.CreateProduct,
  );

router.route('/price-range').get(ProductController.GetPriceRange);

router
  .route('/:id')
  .get(optionalAuth, ProductController.GetSingleProduct)
  .patch(
    auth(Role.ADMIN),
    upload.array('images', 10),
    validateRequest(ProductValidation.UpdateProductSchema),
    ProductController.UpdateProduct,
  )
  .delete(auth(Role.ADMIN), ProductController.DeleteProduct);

export const ProductRoutes = router;

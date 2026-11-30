import { Request, Response } from 'express';
import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import pick from '../../utils/PickFunction';
import { CouponService } from './coupon.service';

const COUPON_FILTERABLE_FIELDS = ['searchTerm', 'status', 'expiry'];
const COUPON_PAGINATION_FIELDS = ['page', 'limit', 'sort', 'order'];

const CreateCoupon = catchAsync(async (req: Request, res: Response) => {
  const result = await CouponService.CreateCoupon(req.body);
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.CREATED,
    message: 'Coupon created successfully',
    data: result,
  });
});

const GetAllCoupons = catchAsync(async (req: Request, res: Response) => {
  const filters = pick(req.query, COUPON_FILTERABLE_FIELDS);
  const options = pick(req.query, COUPON_PAGINATION_FIELDS);
  const result = await CouponService.GetAllCoupons(filters, options);
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Coupons retrieve successful',
    meta: result.meta,
    data: result.data,
  });
});

const GetCouponStats = catchAsync(async (_req: Request, res: Response) => {
  const result = await CouponService.GetCouponStats();
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Coupon statistics retrieve successful',
    data: result,
  });
});

const GetSingleCoupon = catchAsync(async (req: Request, res: Response) => {
  const result = await CouponService.GetSingleCoupon(req.params.id);
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Coupon retrieve successful',
    data: result,
  });
});

const UpdateCoupon = catchAsync(async (req: Request, res: Response) => {
  const result = await CouponService.UpdateCoupon(req.params.id, req.body);
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Coupon updated successfully',
    data: result,
  });
});

const SetCouponStatus = catchAsync(async (req: Request, res: Response) => {
  const result = await CouponService.SetCouponStatus(req.params.id, req.body.isActive);
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: result.isActive ? 'Coupon activated' : 'Coupon deactivated',
    data: result,
  });
});

const DeleteCoupon = catchAsync(async (req: Request, res: Response) => {
  await CouponService.DeleteCoupon(req.params.id);
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Coupon deleted successfully',
    data: null,
  });
});

const GetAnnouncements = catchAsync(async (_req: Request, res: Response) => {
  const result = await CouponService.GetAnnouncements();
  // Browsers revalidate every time (ETag keeps it cheap); the service caches.
  res.set('Cache-Control', 'no-cache');
  // sendResponse turns an empty array into data: [] unchanged.
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Active coupons retrieve successful',
    data: result,
  });
});

export const CouponController = {
  CreateCoupon,
  GetAllCoupons,
  GetCouponStats,
  GetSingleCoupon,
  UpdateCoupon,
  SetCouponStatus,
  DeleteCoupon,
  GetAnnouncements,
};

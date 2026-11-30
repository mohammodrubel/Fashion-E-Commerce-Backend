import { Request, Response } from 'express';
import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { ShippingService } from './shipping.service';

const CreateShippingMethod = catchAsync(async (req: Request, res: Response) => {
  const result = await ShippingService.CreateShippingMethod(req.body);
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.CREATED,
    message: 'Shipping method created successfully',
    data: result,
  });
});

const GetActiveShippingMethods = catchAsync(async (_req: Request, res: Response) => {
  const result = await ShippingService.GetActiveShippingMethods();
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Shipping methods retrieve successful',
    data: result,
  });
});

const GetAllShippingMethods = catchAsync(async (_req: Request, res: Response) => {
  const result = await ShippingService.GetAllShippingMethods();
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Shipping methods retrieve successful',
    data: result,
  });
});

const UpdateShippingMethod = catchAsync(async (req: Request, res: Response) => {
  const result = await ShippingService.UpdateShippingMethod(req.params.id, req.body);
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Shipping method updated successfully',
    data: result,
  });
});

const DeleteShippingMethod = catchAsync(async (req: Request, res: Response) => {
  await ShippingService.DeleteShippingMethod(req.params.id);
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Shipping method deleted successfully',
    data: null,
  });
});

export const ShippingController = {
  CreateShippingMethod,
  GetActiveShippingMethods,
  GetAllShippingMethods,
  UpdateShippingMethod,
  DeleteShippingMethod,
};

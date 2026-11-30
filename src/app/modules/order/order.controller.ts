import { Request, Response } from 'express';
import httpStatus from 'http-status';
import { User } from '@prisma/client';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import pick from '../../utils/PickFunction';
import { OrderService } from './order.service';

const ORDER_FILTERABLE_FIELDS = [
  'searchTerm',
  'status',
  'paymentStatus',
  'paymentMethod',
  'userId',
  'needsAttention',
];
const ORDER_PAGINATION_FIELDS = ['page', 'limit', 'sort', 'order'];

const CreateOrder = catchAsync(async (req: Request, res: Response) => {
  const result = await OrderService.CreateOrder(
    req.user as User,
    req.body,
    req.ip ?? '127.0.0.1',
  );
  sendResponse(res, {
    success: true,
    statusCode: result.duplicate ? httpStatus.OK : httpStatus.CREATED,
    message: 'Order placed successfully',
    data: result,
  });
});

const GetMyOrders = catchAsync(async (req: Request, res: Response) => {
  const options = pick(req.query, ORDER_PAGINATION_FIELDS);
  const result = await OrderService.GetMyOrders(req.user.id, options);
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Orders retrieve successful',
    meta: result.meta,
    data: result.data,
  });
});

const GetMyOrder = catchAsync(async (req: Request, res: Response) => {
  const result = await OrderService.GetMyOrder(req.user.id, req.params.id);
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Order retrieve successful',
    data: result,
  });
});

const CancelMyOrder = catchAsync(async (req: Request, res: Response) => {
  const result = await OrderService.CancelMyOrder(req.user.id, req.params.id, req.body?.reason);
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Order cancelled',
    data: result,
  });
});

const GetAllOrders = catchAsync(async (req: Request, res: Response) => {
  const filters = pick(req.query, ORDER_FILTERABLE_FIELDS);
  const options = pick(req.query, ORDER_PAGINATION_FIELDS);
  const result = await OrderService.GetAllOrders(filters, options);
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Orders retrieve successful',
    meta: result.meta,
    data: result.data,
  });
});

const GetOrderStats = catchAsync(async (_req: Request, res: Response) => {
  const result = await OrderService.GetOrderStats();
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Order statistics retrieve successful',
    data: result,
  });
});

const GetSingleOrder = catchAsync(async (req: Request, res: Response) => {
  const result = await OrderService.GetSingleOrder(req.params.id);
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Order retrieve successful',
    data: result,
  });
});

const UpdateOrderStatus = catchAsync(async (req: Request, res: Response) => {
  const result = await OrderService.UpdateOrderStatus(req.params.id, req.body, req.user.id);
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Order status updated',
    data: result,
  });
});

const MarkOrderPaid = catchAsync(async (req: Request, res: Response) => {
  const result = await OrderService.MarkOrderPaid(req.params.id, req.user.id, req.body.note);
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Payment marked as received',
    data: result,
  });
});

const RefundOrder = catchAsync(async (req: Request, res: Response) => {
  const result = await OrderService.RefundOrder(req.params.id, req.body, req.user.id);
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Refund recorded',
    data: result,
  });
});

export const OrderController = {
  CreateOrder,
  GetMyOrders,
  GetMyOrder,
  CancelMyOrder,
  GetAllOrders,
  GetOrderStats,
  GetSingleOrder,
  UpdateOrderStatus,
  MarkOrderPaid,
  RefundOrder,
};

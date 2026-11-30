import { Request, Response } from 'express';
import httpStatus from 'http-status';
import { Role } from '@prisma/client';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import config from '../../config';
import { CallbackHint, PaymentService } from './payment.service';

const HINTS: CallbackHint[] = ['success', 'fail', 'cancel'];

// The customer's browser lands here from EPS. Whatever the URL claims, the
// result is verified server-to-server before anything changes.
const EpsCallback = catchAsync(async (req: Request, res: Response) => {
  const { merchantTransactionId, result } = req.params;
  const hint = HINTS.find((h) => h === result);
  const target = new URL('/payment/result', config.frontend_url);

  try {
    const orderId = await PaymentService.syncTransaction(merchantTransactionId, hint);
    if (orderId) target.searchParams.set('order', orderId);
  } catch (error) {
    console.error('EPS callback could not be verified:', error instanceof Error ? error.message : error);
    const orderId = await PaymentService.findOrderId(merchantTransactionId);
    if (orderId) target.searchParams.set('order', orderId);
  }

  res.redirect(303, target.toString());
});

const RetryPayment = catchAsync(async (req: Request, res: Response) => {
  const result = await PaymentService.RetryPayment(
    req.params.orderId,
    req.user.id,
    req.ip ?? '127.0.0.1',
  );
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Payment started',
    data: result,
  });
});

const VerifyPayment = catchAsync(async (req: Request, res: Response) => {
  const result = await PaymentService.VerifyPayment(
    req.params.orderId,
    req.user.id,
    req.user.role === Role.ADMIN,
  );
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Payment status checked',
    data: result,
  });
});

export const PaymentController = { EpsCallback, RetryPayment, VerifyPayment };

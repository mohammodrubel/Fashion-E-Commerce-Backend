import { Request, Response } from 'express';
import httpStatus from 'http-status';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { CheckoutService } from './checkout.service';

const GetQuote = catchAsync(async (req: Request, res: Response) => {
  const result = await CheckoutService.GetQuote(req.body, req.user?.id);
  sendResponse(res, {
    success: true,
    statusCode: httpStatus.OK,
    message: 'Cart priced successfully',
    data: result,
  });
});

export const CheckoutController = { GetQuote };

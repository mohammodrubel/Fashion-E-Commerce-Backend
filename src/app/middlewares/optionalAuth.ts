import jwt, { JwtPayload } from 'jsonwebtoken';
import { NextFunction, Request, Response } from 'express';
import config from '../config';
import prisma from '../utils/prisma';

// For public routes that behave a little differently for a signed-in customer.
// A missing or invalid token is treated as a guest, never as an error.
const optionalAuth = async (req: Request, _res: Response, next: NextFunction) => {
  const token = req.headers.authorization?.startsWith('Bearer ')
    ? req.headers.authorization.split(' ')[1]
    : undefined;

  if (!token) return next();

  try {
    const { id } = jwt.verify(token, config.jwt_access_token_secret as string) as JwtPayload;
    const user = id ? await prisma.user.findUnique({ where: { id: id as string } }) : null;
    if (user?.isActive) req.user = user;
  } catch {
    // guest
  }

  next();
};

export default optionalAuth;

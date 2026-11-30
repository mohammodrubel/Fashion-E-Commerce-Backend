import express from 'express';
import validateRequest from '../../middlewares/validateRequest';
import auth from '../../middlewares/auth';
import AuthValidation from './auth.validation';
import AuthController from './auth.controller';
import rateLimit, { MINUTE } from '../../middlewares/rateLimit';

const router = express.Router();

const byEmail = (req: express.Request) =>
  `${req.ip}:${String(req.body?.email ?? '').toLowerCase()}`;

const loginPerAccount = rateLimit({ windowMs: 15 * MINUTE, max: 10, key: byEmail });
const loginPerAddress = rateLimit({ windowMs: 15 * MINUTE, max: 60 });
const registerLimit = rateLimit({ windowMs: 60 * MINUTE, max: 20 });
const forgotLimit = rateLimit({ windowMs: 60 * MINUTE, max: 5, key: byEmail });
const resetLimit = rateLimit({ windowMs: 15 * MINUTE, max: 10 });
const changeLimit = rateLimit({ windowMs: 15 * MINUTE, max: 10, key: (req) => req.user.id });
const googleLimit = rateLimit({ windowMs: 15 * MINUTE, max: 30 });

router.post(
  '/login',
  loginPerAddress,
  loginPerAccount,
  validateRequest(AuthValidation.LoginSchema),
  AuthController.Login,
);
//demo
router.post(
  '/register',
  registerLimit,
  validateRequest(AuthValidation.RegisterSchema),
  AuthController.Register,
);

router.patch(
  '/change-password',
  auth(),
  changeLimit,
  validateRequest(AuthValidation.ChangePasswordSchema),
  AuthController.ChangePassword,
);

router.patch(
  '/set-password',
  auth(),
  validateRequest(AuthValidation.SetPasswordSchema),
  AuthController.SetPassword,
);

router.post('/logout', AuthController.Logout);

router.post(
  '/forgot-password',
  forgotLimit,
  validateRequest(AuthValidation.ForgotPasswordSchema),
  AuthController.ForgotPassword,
);

router.post(
  '/reset-password',
  resetLimit,
  validateRequest(AuthValidation.ResetPasswordSchema),
  AuthController.ResetPassword,
);

router.post(
  '/google',
  googleLimit,
  validateRequest(AuthValidation.GoogleLoginSchema),
  AuthController.GoogleLogin,
);

export const AuthRoutes = router;

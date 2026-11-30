import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import prisma from '../../utils/prisma';
import bcrypt from 'bcrypt';
import crypto from 'crypto';
import AuthUtils from './auth.utils';
import config from '../../config';
import { JwtPayload } from 'jsonwebtoken';
import { ILogin, IRegister, IResetPassword, IGoogleLogin } from './auth.interface';
import { sendPasswordResetEmail } from '../../utils/email';

// Compared against when there is no account, to keep response times alike.
const UNKNOWN_USER_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 10);

const hashResetToken = (token: string) =>
  crypto.createHash('sha256').update(token).digest('hex');

const assertActive = (user: { isActive: boolean }) => {
  if (!user.isActive) {
    throw new AppError(httpStatus.FORBIDDEN, 'This account has been deactivated');
  }
};

const Login = async (payload: ILogin) => {
  const user = await prisma.user.findFirst({
    where: { email: payload.email },
  });

  // One answer for unknown address, missing password and wrong password, so
  // the endpoint cannot be used to discover who has an account.
  const isPasswordMatched = await bcrypt.compare(
    payload.password,
    user?.passwordHash ?? UNKNOWN_USER_HASH,
  );

  if (!user || !user.passwordHash || !isPasswordMatched) {
    throw new AppError(httpStatus.UNAUTHORIZED, 'Invalid email or password');
  }

  assertActive(user);

  const jwtPayload = {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
  };

  const access_token = AuthUtils.CreateToken(
    jwtPayload,
    config.jwt_access_token_secret as string,
    config.jwt_access_token_expires_in as string,
  );

  const refresh_token = AuthUtils.CreateToken(
    jwtPayload,
    config.jwt_refresh_token_secret as string,
    config.jwt_refresh_token_expires_in as string,
  );

  return { access_token, refresh_token };
};

const Register = async (payload: IRegister) => {
  const isUserExists = await prisma.user.findFirst({
    where: { email: payload.email },
  });

  if (isUserExists) {
    throw new AppError(httpStatus.CONFLICT, 'User already exists');
  }

  const hashedPassword = await bcrypt.hash(
    payload.password,
    Number(config.bcrypt_salt_rounds),
  );

  const user = await prisma.user.create({
    data: {
      name: payload.name,
      email: payload.email,
      passwordHash: hashedPassword,
      // Never taken from the request: public sign-up only creates customers.
      role: 'USER',
    },
  });

  const jwtPayload = {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
  };

  const access_token = AuthUtils.CreateToken(
    jwtPayload,
    config.jwt_access_token_secret as string,
    config.jwt_access_token_expires_in as string,
  );

  const refresh_token = AuthUtils.CreateToken(
    jwtPayload,
    config.jwt_refresh_token_secret as string,
    config.jwt_refresh_token_expires_in as string,
  );

  return { access_token, refresh_token };
};

const ChangePassword = async (
  payload: {
    old_password: string;
    new_password: string;
  },
  user: JwtPayload,
) => {
  const isUserValid = await prisma.user.findFirst({
    where: { id: user.id },
  });

  if (!isUserValid) {
    throw new AppError(httpStatus.NOT_FOUND, 'No user found');
  }

  if (!isUserValid.passwordHash) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      'No password set on this account yet. Use "Set password" instead.',
    );
  }

  const isPasswordMatched = await bcrypt.compare(
    payload.old_password,
    isUserValid.passwordHash,
  );

  if (!isPasswordMatched) {
    // Not 401: the session is fine, only the typed password is wrong.
    throw new AppError(httpStatus.BAD_REQUEST, 'Current password is incorrect');
  }

  const hashedPassword = await bcrypt.hash(
    payload.new_password,
    Number(config.bcrypt_salt_rounds),
  );

  await prisma.user.update({
    where: { id: user.id },
    data: { passwordHash: hashedPassword },
  });
};

const SetPassword = async (
  payload: { new_password: string },
  user: JwtPayload,
) => {
  const isUserValid = await prisma.user.findFirst({
    where: { id: user.id },
  });

  if (!isUserValid) {
    throw new AppError(httpStatus.NOT_FOUND, 'No user found');
  }

  if (isUserValid.passwordHash) {
    throw new AppError(
      httpStatus.CONFLICT,
      'A password is already set on this account. Use "Change password" instead.',
    );
  }

  const hashedPassword = await bcrypt.hash(
    payload.new_password,
    Number(config.bcrypt_salt_rounds),
  );

  await prisma.user.update({
    where: { id: user.id },
    data: { passwordHash: hashedPassword },
  });
};

const ForgotPassword = async (email: string) => {
  const user = await prisma.user.findFirst({ where: { email } });

  // Silent success — don't reveal whether email exists
  if (!user) return;

  const token = crypto.randomBytes(32).toString('hex');
  const expiry = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

  await prisma.user.update({
    where: { id: user.id },
    data: {
      // Only the hash is stored: a database leak does not expose usable links.
      resetPasswordToken: hashResetToken(token),
      resetPasswordTokenExpiry: expiry,
    },
  });

  const resetUrl = `${config.frontend_url}/reset-password?token=${token}`;
  // A mail failure must not answer differently from an unknown address.
  try {
    await sendPasswordResetEmail(email, resetUrl);
  } catch (error) {
    console.error('Password reset email failed:', error instanceof Error ? error.message : error);
  }
};

const ResetPassword = async (payload: IResetPassword) => {
  const user = await prisma.user.findFirst({
    where: {
      resetPasswordToken: hashResetToken(payload.token),
      resetPasswordTokenExpiry: { gt: new Date() },
    },
  });

  if (!user) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Invalid or expired reset token');
  }

  const hashedPassword = await bcrypt.hash(
    payload.password,
    Number(config.bcrypt_salt_rounds),
  );

  await prisma.user.update({
    where: { id: user.id },
    data: {
      passwordHash: hashedPassword,
      resetPasswordToken: null,
      resetPasswordTokenExpiry: null,
    },
  });
};

const GoogleLogin = async (payload: IGoogleLogin) => {
  if (!config.google_client_id) {
    throw new AppError(httpStatus.SERVICE_UNAVAILABLE, 'Google sign-in is not configured');
  }
  const invalid = () => new AppError(httpStatus.UNAUTHORIZED, 'Invalid Google token');

  // The token must have been issued to this application. Without this check a
  // token obtained by any other site would sign its holder in here.
  const tokenInfo = await fetch(
    `https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(payload.id_token)}`,
  );
  if (!tokenInfo.ok) throw invalid();
  const { aud } = (await tokenInfo.json()) as { aud?: string };
  if (aud !== config.google_client_id) throw invalid();

  const response = await fetch(
    `https://www.googleapis.com/oauth2/v3/userinfo`,
    { headers: { Authorization: `Bearer ${payload.id_token}` } },
  );

  if (!response.ok) {
    throw new AppError(httpStatus.UNAUTHORIZED, 'Invalid Google token');
  }

  const googleUser = await response.json() as {
    sub: string;
    name?: string;
    email?: string;
    picture?: string;
    email_verified?: boolean | string;
  };

  if (!googleUser.email) {
    throw new AppError(httpStatus.UNAUTHORIZED, 'Google account has no email');
  }
  if (String(googleUser.email_verified) !== 'true') {
    throw new AppError(httpStatus.UNAUTHORIZED, 'Google email address is not verified');
  }

  let user = await prisma.user.findFirst({
    where: { email: googleUser.email },
  });

  if (!user) {
    user = await prisma.user.create({
      data: {
        name: googleUser.name || googleUser.email,
        email: googleUser.email,
        passwordHash: null,
        role: 'USER',
      },
    });
  }

  assertActive(user);

  const jwtPayload = {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
  };

  const access_token = AuthUtils.CreateToken(
    jwtPayload,
    config.jwt_access_token_secret as string,
    config.jwt_access_token_expires_in as string,
  );

  const refresh_token = AuthUtils.CreateToken(
    jwtPayload,
    config.jwt_refresh_token_secret as string,
    config.jwt_refresh_token_expires_in as string,
  );

  return { access_token, refresh_token };
};

const AuthService = {
  Login,
  Register,
  ChangePassword,
  SetPassword,
  ForgotPassword,
  ResetPassword,
  GoogleLogin,
};

export default AuthService;

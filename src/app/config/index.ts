import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.join(process.cwd(), '.env') });

export default {
  node_env: process.env.NODE_ENV,
  port: process.env.PORT,

  bcrypt_salt_rounds: process.env.BCRYPT_SALT_ROUNDS,
  gemini_api_key:process.env.GEMINI_API_KEY,
  jwt_access_token_secret: process.env.JWT_ACCESS_TOKEN_SECRET,
  jwt_access_token_expires_in: process.env.JWT_ACCESS_TOKEN_EXPIRES_IN,
  deepseek:{
    deepSeekApiKey:process.env.DEEPSEEK_API_KEY,
    deepSeekApiUrl:process.env.API_URL
  },

  jwt_refresh_token_secret: process.env.JWT_REFRESH_TOKEN_SECRET,
  jwt_refresh_token_expires_in: process.env.JWT_REFRESH_TOKEN_EXPIRES_IN,
  cloudinary: {
    cloud_name: process.env.CLOUD_NAME,
    api_key: process.env.API_KEY,
    api_secret: process.env.API_SECRET,
  },
  email_user: process.env.EMAIL_USER,
  email_pass: process.env.EMAIL_PASS,
  google_client_id: process.env.GOOGLE_CLIENT_ID,
  frontend_url: process.env.FRONTEND_URL || 'http://localhost:3000',
  backend_url: process.env.BACKEND_URL || 'http://localhost:9000',
  // Minutes an unpaid online order keeps its stock and coupon before expiring.
  order_payment_ttl_minutes: Number(process.env.ORDER_PAYMENT_TTL_MINUTES) || 30,
  // Most unpaid, unconfirmed orders one customer may hold at once.
  max_pending_orders: Number(process.env.MAX_PENDING_ORDERS) || 5,
  trust_proxy: Number(process.env.TRUST_PROXY) || 0,
  eps: {
    base_url: process.env.EPS_BASE_URL,
    username: process.env.EPS_USERNAME,
    password: process.env.EPS_PASSWORD,
    merchant_id: process.env.EPS_MERCHANT_ID,
    store_id: process.env.EPS_STORE_ID,
    hash_key: process.env.EPS_HASH_KEY,
  },
};

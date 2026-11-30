/**
 * EPS (Easy Payment System) HTTP client.
 *
 * Endpoints, headers and field names follow EPS's own GitHub organisation
 * (github.com/EPS-PG: EPS_Laravel config and EPS_Woocommerce) and were checked
 * against the sandbox:
 *   POST /v1/Auth/GetToken
 *   POST /v1/EPSEngine/InitializeEPS
 *   GET  /v1/EPSEngine/CheckMerchantTransactionStatus?merchantTransactionId=
 * x-hash = base64(HMAC-SHA512(value, key = hash key)), where value is the user
 * name for the token call and the merchant transaction id for the others.
 *
 * Never log request headers, bodies or tokens from this file.
 */
import { createHmac, randomInt } from 'crypto';
import httpStatus from 'http-status';
import config from '../../config';
import AppError from '../../errors/AppError';

const TIMEOUT_MS = 20000;

export const isEpsConfigured = () => Object.values(config.eps).every(Boolean);

export const createEpsHash = (value: string, hashKey = config.eps.hash_key as string) =>
  createHmac('sha512', Buffer.from(hashKey, 'utf8')).update(value, 'utf8').digest('base64');

// Millisecond timestamp plus six random digits: numeric, unique, unguessable
// enough to be used in callback URLs.
export const createMerchantTransactionId = () => `${Date.now()}${randomInt(100000, 1000000)}`;

const gatewayError = (message: string) => new AppError(httpStatus.BAD_GATEWAY, message);

export class EpsBusyError extends AppError {
  constructor() {
    super(
      httpStatus.SERVICE_UNAVAILABLE,
      'The payment gateway is busy. Please try again in a minute.',
    );
  }
}

class EpsUnauthorizedError extends AppError {
  constructor() {
    super(httpStatus.BAD_GATEWAY, 'Payment gateway authentication failed');
  }
}

type Json = Record<string, unknown>;

const request = async (
  path: string,
  options: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: Json },
): Promise<Json> => {
  let response: Response;
  try {
    response = await fetch(`${config.eps.base_url}${path}`, {
      method: options.method,
      headers: { 'Content-Type': 'application/json', ...options.headers },
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw gatewayError('The payment gateway could not be reached. Please try again.');
  }

  if (response.status === 429) throw new EpsBusyError();
  if (response.status === 401) throw new EpsUnauthorizedError();

  const data = (await response.json().catch(() => null)) as Json | null;
  if (!response.ok || !data) {
    throw gatewayError(`The payment gateway returned an error (HTTP ${response.status})`);
  }
  return data;
};

// The sandbox rate limits, so a token is reused briefly instead of fetched for
// every call. EPS's expireDate carries no time zone and is not relied on: the
// lifetime here is short, and a rejected token is replaced at once.
const TOKEN_REUSE_MS = 5 * 60 * 1000;
let cachedToken: { value: string; until: number } | null = null;

const forgetToken = () => {
  cachedToken = null;
};

const getToken = async (): Promise<string> => {
  if (cachedToken && cachedToken.until > Date.now()) return cachedToken.value;
  if (!isEpsConfigured()) {
    throw new AppError(httpStatus.SERVICE_UNAVAILABLE, 'Online payment is not configured');
  }
  const data = await request('/v1/Auth/GetToken', {
    method: 'POST',
    headers: { 'x-hash': createEpsHash(config.eps.username as string) },
    body: { userName: config.eps.username, password: config.eps.password },
  });
  if (typeof data.token !== 'string' || !data.token) {
    throw gatewayError('Payment gateway authentication failed');
  }
  cachedToken = { value: data.token, until: Date.now() + TOKEN_REUSE_MS };
  return data.token;
};

// A signed, authenticated call. `signedValue` is what EPS expects hashed.
const authorized = async (
  path: string,
  signedValue: string,
  options: { method: 'GET' | 'POST'; body?: Json },
): Promise<Json> => {
  const send = async () =>
    request(path, {
      ...options,
      headers: {
        Authorization: `Bearer ${await getToken()}`,
        'x-hash': createEpsHash(signedValue),
      },
    });

  const reused = cachedToken !== null;
  try {
    return await send();
  } catch (error) {
    if (!(error instanceof EpsUnauthorizedError)) throw error;
    forgetToken();
    if (!reused) throw error;
    return send();
  }
};

export type EpsPaymentInput = {
  merchantTransactionId: string;
  orderNumber: string;
  orderId: string;
  amount: number;
  ipAddress: string;
  callbackBase: string;
  customer: {
    name: string;
    email: string;
    phone: string;
    address: string;
    city: string;
    state: string;
    postcode: string;
  };
  products: { name: string; quantity: number; unitPrice: number; category: string }[];
};

const initializePayment = async (input: EpsPaymentInput) => {
  const { customer, products, merchantTransactionId, callbackBase } = input;
  const itemCount = products.reduce((sum, p) => sum + p.quantity, 0);

  const data = await authorized('/v1/EPSEngine/InitializeEPS', merchantTransactionId, {
    method: 'POST',
    body: {
      merchantId: config.eps.merchant_id,
      storeId: config.eps.store_id,
      CustomerOrderId: input.orderNumber,
      merchantTransactionId,
      transactionTypeId: 1,
      financialEntityId: 0,
      transitionStatusId: 0,
      deviceTypeId: 4,
      version: '1',
      transactionDate: new Date().toISOString(),
      totalAmount: input.amount,
      ipAddress: input.ipAddress,
      successUrl: `${callbackBase}/success`,
      failUrl: `${callbackBase}/fail`,
      cancelUrl: `${callbackBase}/cancel`,
      customerName: customer.name,
      customerEmail: customer.email,
      customerPhone: customer.phone,
      customerAddress: customer.address,
      customerAddress2: '',
      customerCity: customer.city,
      customerState: customer.state,
      customerPostcode: customer.postcode,
      customerCountry: 'BD',
      shipmentName: customer.name,
      shipmentAddress: customer.address,
      shipmentAddress2: '',
      shipmentCity: customer.city,
      shipmentState: customer.state,
      shipmentPostcode: customer.postcode,
      shipmentCountry: 'BD',
      valueA: input.orderId,
      valueB: '',
      valueC: '',
      valueD: '',
      shippingMethod: 'NO',
      noOfItem: String(itemCount),
      productName: products.map((p) => p.name).join(', ').slice(0, 200),
      productProfile: 'general',
      productCategory: products[0]?.category || 'general',
      ProductList: products.map((p) => ({
        ProductName: p.name,
        NoOfItem: String(p.quantity),
        ProductProfile: 'general',
        ProductCategory: p.category || 'general',
        ProductPrice: p.unitPrice.toFixed(2),
      })),
    },
  });

  const redirectUrl = typeof data.RedirectURL === 'string' ? data.RedirectURL : '';
  if (!/^https:\/\//i.test(redirectUrl)) {
    const reason = typeof data.ErrorMessage === 'string' && data.ErrorMessage;
    throw gatewayError(reason || 'The payment gateway did not start the payment');
  }

  return {
    redirectUrl,
    gatewayTransactionId: typeof data.TransactionId === 'string' ? data.TransactionId : null,
  };
};

// Only these response fields are kept; the rest repeats customer details.
const STORED_FIELDS = [
  'MerchantTransactionId',
  'EPSTransactionId',
  'Status',
  'TotalAmount',
  'StoreAmount',
  'TransactionDate',
  'TransactionType',
  'FinancialEntity',
  'PaymentReferance',
  'ErrorCode',
  'ErrorMessage',
];

const text = (value: unknown) =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : null;

const verifyTransaction = async (merchantTransactionId: string) => {
  const data = await authorized(
    `/v1/EPSEngine/CheckMerchantTransactionStatus?merchantTransactionId=${encodeURIComponent(merchantTransactionId)}`,
    merchantTransactionId,
    { method: 'GET' },
  );

  // Only "Success" proves payment. EPS also reports "Cancel" for a payment that
  // has merely not been completed yet, so other values are not final.
  return {
    isSuccess: String(data.Status ?? '').trim().toLowerCase() === 'success',
    gatewayStatus: text(data.Status),
    merchantTransactionId: text(data.MerchantTransactionId),
    gatewayTransactionId: text(data.EPSTransactionId),
    amount: data.TotalAmount === null || data.TotalAmount === undefined ? null : Number(data.TotalAmount),
    financialEntity: text(data.FinancialEntity),
    errorMessage: text(data.ErrorMessage),
    raw: Object.fromEntries(STORED_FIELDS.map((key) => [key, text(data[key])])),
  };
};

export const EpsClient = { initializePayment, verifyTransaction, forgetToken };

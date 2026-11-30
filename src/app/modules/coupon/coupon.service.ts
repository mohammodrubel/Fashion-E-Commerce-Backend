import httpStatus from 'http-status';
import { Coupon, DiscountType, Prisma, RedemptionStatus } from '@prisma/client';
import prisma from '../../utils/prisma';
import AppError from '../../errors/AppError';
import calculatePagination, { PaginationOptions } from '../../utils/pagination';
import { toMinor } from '../../utils/money';
import { CouponFilters, CouponPayload, UpdateCouponPayload } from './coupon.interface';

type Db = Prisma.TransactionClient;

// A redemption counts against limits from the moment an order reserves it.
const HELD: RedemptionStatus[] = [RedemptionStatus.RESERVED, RedemptionStatus.REDEEMED];

export const normalizeCode = (code: string) => code.trim().toUpperCase();

const unique = (ids?: string[]) => [...new Set(ids ?? [])];

const badRequest = (message: string): never => {
  throw new AppError(httpStatus.BAD_REQUEST, message);
};

// ---------------------------------------------------------------------------
// Announcement cache (public topbar). Cleared on every coupon or usage change.
// ---------------------------------------------------------------------------
const ANNOUNCEMENT_TTL_MS = 60 * 1000;
let announcementCache: { until: number; rows: AnnouncementRow[] } | null = null;

type AnnouncementRow = Coupon & { used: number };

export const invalidateAnnouncements = () => {
  announcementCache = null;
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
type CouponState = Omit<Coupon, 'id' | 'createdAt' | 'updatedAt' | 'deletedAt'>;

const toState = (payload: UpdateCouponPayload, current?: Coupon): CouponState => {
  const pick = <V>(next: V | undefined, fallback: V): V => (next === undefined ? fallback : next);
  const decimal = (value: number) => new Prisma.Decimal(value);

  return {
    code: payload.code !== undefined ? normalizeCode(payload.code) : current!.code,
    title: pick(payload.title?.trim(), current?.title as string),
    description: pick(payload.description, current?.description ?? null),
    discountType: pick(payload.discountType, current?.discountType as DiscountType),
    discountValue:
      payload.discountValue !== undefined ? decimal(payload.discountValue) : current!.discountValue,
    minPurchaseAmount:
      payload.minPurchaseAmount !== undefined
        ? decimal(payload.minPurchaseAmount)
        : (current?.minPurchaseAmount ?? decimal(0)),
    // 0 and null both mean "no maximum".
    maxDiscountAmount:
      payload.maxDiscountAmount !== undefined
        ? payload.maxDiscountAmount
          ? decimal(payload.maxDiscountAmount)
          : null
        : (current?.maxDiscountAmount ?? null),
    startsAt: payload.startsAt !== undefined ? new Date(payload.startsAt) : current!.startsAt,
    expiresAt: payload.expiresAt !== undefined ? new Date(payload.expiresAt) : current!.expiresAt,
    totalUsageLimit: pick(payload.totalUsageLimit, current?.totalUsageLimit ?? null),
    perCustomerLimit: pick(payload.perCustomerLimit, current?.perCustomerLimit ?? null),
    applicableProductIds: unique(pick(payload.applicableProductIds, current?.applicableProductIds)),
    applicableCategoryIds: unique(
      pick(payload.applicableCategoryIds, current?.applicableCategoryIds),
    ),
    excludedProductIds: unique(pick(payload.excludedProductIds, current?.excludedProductIds)),
    excludedCategoryIds: unique(pick(payload.excludedCategoryIds, current?.excludedCategoryIds)),
    freeShipping: pick(payload.freeShipping, current?.freeShipping ?? false),
    isActive: pick(payload.isActive, current?.isActive ?? true),
  };
};

const assertValidState = async (state: CouponState) => {
  const value = toMinor(state.discountValue);

  if (value <= 0 && !state.freeShipping) {
    badRequest('Discount value must be greater than 0 (or enable free shipping)');
  }
  if (state.discountType === DiscountType.PERCENTAGE && value > 10000) {
    badRequest('Percentage discount cannot exceed 100');
  }
  if (state.expiresAt <= state.startsAt) {
    badRequest('Expiration date must be after the start date');
  }
  if (
    state.totalUsageLimit &&
    state.perCustomerLimit &&
    state.perCustomerLimit > state.totalUsageLimit
  ) {
    badRequest('Per-customer limit cannot exceed the total usage limit');
  }
  if (state.applicableProductIds.some((id) => state.excludedProductIds.includes(id))) {
    badRequest('A product cannot be both applicable and excluded');
  }
  if (state.applicableCategoryIds.some((id) => state.excludedCategoryIds.includes(id))) {
    badRequest('A category cannot be both applicable and excluded');
  }
};

// Only newly chosen ids are checked, so a coupon that references a product
// deleted later can still be edited.
const assertReferencesExist = async (state: CouponState, current?: Coupon) => {
  const added = (next: string[], previous: string[] = []) =>
    next.filter((id) => !previous.includes(id));

  const productIds = unique([
    ...added(state.applicableProductIds, current?.applicableProductIds),
    ...added(state.excludedProductIds, current?.excludedProductIds),
  ]);
  const categoryIds = unique([
    ...added(state.applicableCategoryIds, current?.applicableCategoryIds),
    ...added(state.excludedCategoryIds, current?.excludedCategoryIds),
  ]);

  const [products, categories] = await Promise.all([
    productIds.length ? prisma.product.count({ where: { id: { in: productIds } } }) : 0,
    categoryIds.length ? prisma.category.count({ where: { id: { in: categoryIds } } }) : 0,
  ]);

  if (products !== productIds.length) badRequest('One of the selected products no longer exists');
  if (categories !== categoryIds.length) {
    badRequest('One of the selected categories no longer exists');
  }
};

const assertCodeFree = async (code: string, exceptId?: string) => {
  const existing = await prisma.coupon.findUnique({ where: { code } });
  if (existing && existing.id !== exceptId) {
    throw new AppError(
      httpStatus.CONFLICT,
      existing.deletedAt
        ? `The code ${code} belonged to a deleted coupon with order history. Use another code.`
        : `A coupon with code ${code} already exists`,
    );
  }
};

const usageByCoupon = async (couponIds: string[]) => {
  const rows = couponIds.length
    ? await prisma.couponRedemption.groupBy({
        by: ['couponId', 'status'],
        where: { couponId: { in: couponIds }, status: { in: HELD } },
        _count: { _all: true },
        _sum: { discountAmount: true },
      })
    : [];

  return (couponId: string) => {
    const own = rows.filter((row) => row.couponId === couponId);
    const redeemed = own.find((row) => row.status === RedemptionStatus.REDEEMED);
    const reserved = own.find((row) => row.status === RedemptionStatus.RESERVED);
    return {
      used: redeemed?._count._all ?? 0,
      reserved: reserved?._count._all ?? 0,
      totalDiscountGiven: Number(redeemed?._sum.discountAmount ?? 0),
    };
  };
};

const describeCoupon = (coupon: Coupon, usage: ReturnType<Awaited<ReturnType<typeof usageByCoupon>>>) => {
  const now = new Date();
  const remaining =
    coupon.totalUsageLimit === null
      ? null
      : Math.max(coupon.totalUsageLimit - usage.used - usage.reserved, 0);

  const state = !coupon.isActive
    ? 'INACTIVE'
    : coupon.expiresAt <= now
      ? 'EXPIRED'
      : coupon.startsAt > now
        ? 'SCHEDULED'
        : remaining === 0
          ? 'EXHAUSTED'
          : 'ACTIVE';

  return { ...coupon, state, usage: { ...usage, remaining } };
};

// ---------------------------------------------------------------------------
// Used by checkout
// ---------------------------------------------------------------------------

/**
 * Looks a code up and explains why it cannot be used right now. When `db` is a
 * transaction that already locked the coupon row, the usage counts are exact.
 */
export const findUsableCoupon = async (db: Db, rawCode: string, userId?: string) => {
  const coupon = await db.coupon.findUnique({ where: { code: normalizeCode(rawCode) } });
  const reject = (message: string) => ({ coupon: null, error: message });
  const now = new Date();

  if (!coupon || coupon.deletedAt) return reject('This coupon code does not exist');
  if (!coupon.isActive) return reject('This coupon is not active');
  if (coupon.startsAt > now) return reject('This coupon is not valid yet');
  if (coupon.expiresAt <= now) return reject('This coupon has expired');

  if (coupon.totalUsageLimit !== null) {
    const used = await db.couponRedemption.count({
      where: { couponId: coupon.id, status: { in: HELD } },
    });
    if (used >= coupon.totalUsageLimit) return reject('This coupon has reached its usage limit');
  }

  if (coupon.perCustomerLimit !== null && userId) {
    const used = await db.couponRedemption.count({
      where: { couponId: coupon.id, userId, status: { in: HELD } },
    });
    if (used >= coupon.perCustomerLimit) {
      return reject('You have already used this coupon the maximum number of times');
    }
  }

  return { coupon, error: null };
};

// ---------------------------------------------------------------------------
// Admin CRUD
// ---------------------------------------------------------------------------
const CreateCoupon = async (payload: CouponPayload) => {
  const state = toState(payload);
  await assertValidState(state);
  await assertCodeFree(state.code);
  await assertReferencesExist(state);

  const coupon = await prisma.coupon.create({ data: state });
  invalidateAnnouncements();
  return coupon;
};

const buildWhere = (filters: CouponFilters): Prisma.CouponWhereInput => {
  const now = new Date();
  const and: Prisma.CouponWhereInput[] = [{ deletedAt: null }];

  if (filters.searchTerm) {
    and.push({ code: { contains: filters.searchTerm.trim(), mode: 'insensitive' } });
  }
  if (filters.status === 'active') and.push({ isActive: true });
  if (filters.status === 'inactive') and.push({ isActive: false });
  if (filters.expiry === 'expired') and.push({ expiresAt: { lte: now } });
  if (filters.expiry === 'current') {
    and.push({ startsAt: { lte: now }, expiresAt: { gt: now } });
  }
  if (filters.expiry === 'scheduled') and.push({ startsAt: { gt: now } });

  return { AND: and };
};

const GetAllCoupons = async (filters: CouponFilters, options: PaginationOptions) => {
  const { page, limit, skip, sort, order } = calculatePagination(options);
  const where = buildWhere(filters);
  const sortField = ['code', 'createdAt', 'expiresAt'].includes(sort) ? sort : 'createdAt';

  const [coupons, total] = await Promise.all([
    prisma.coupon.findMany({
      where,
      skip,
      take: limit,
      orderBy: { [sortField]: order === 'asc' ? 'asc' : 'desc' },
    }),
    prisma.coupon.count({ where }),
  ]);
  const usage = await usageByCoupon(coupons.map((c) => c.id));

  return {
    meta: { page, limit, total, totalPage: Math.ceil(total / limit) || 1 },
    data: coupons.map((c) => describeCoupon(c, usage(c.id))),
  };
};

const GetCouponStats = async () => {
  const now = new Date();
  const [total, active, redeemed] = await Promise.all([
    prisma.coupon.count({ where: { deletedAt: null } }),
    prisma.coupon.count({
      where: { deletedAt: null, isActive: true, startsAt: { lte: now }, expiresAt: { gt: now } },
    }),
    prisma.couponRedemption.aggregate({
      where: { status: RedemptionStatus.REDEEMED },
      _count: { _all: true },
      _sum: { discountAmount: true },
    }),
  ]);

  return {
    totalCoupons: total,
    activeCoupons: active,
    totalUses: redeemed._count._all,
    totalDiscountGiven: Number(redeemed._sum.discountAmount ?? 0),
  };
};

const findExisting = async (id: string) => {
  const coupon = await prisma.coupon.findUnique({ where: { id } });
  if (!coupon || coupon.deletedAt) {
    throw new AppError(httpStatus.NOT_FOUND, 'No coupon found with this id');
  }
  return coupon;
};

const GetSingleCoupon = async (id: string) => {
  const coupon = await findExisting(id);
  const usage = await usageByCoupon([id]);
  const redemptions = await prisma.couponRedemption.findMany({
    where: { couponId: id, status: { in: HELD } },
    orderBy: { createdAt: 'desc' },
    take: 200,
    include: {
      user: { select: { id: true, name: true, email: true } },
      order: { select: { id: true, orderNumber: true, total: true, paymentStatus: true } },
    },
  });

  return { ...describeCoupon(coupon, usage(id)), redemptions };
};

const UpdateCoupon = async (id: string, payload: UpdateCouponPayload) => {
  const current = await findExisting(id);
  const state = toState(payload, current);
  await assertValidState(state);
  if (state.code !== current.code) await assertCodeFree(state.code, id);
  await assertReferencesExist(state, current);

  const coupon = await prisma.coupon.update({ where: { id }, data: state });
  invalidateAnnouncements();
  return coupon;
};

const SetCouponStatus = async (id: string, isActive: boolean) => {
  await findExisting(id);
  const coupon = await prisma.coupon.update({ where: { id }, data: { isActive } });
  invalidateAnnouncements();
  return coupon;
};

const DeleteCoupon = async (id: string) => {
  await findExisting(id);

  await prisma.$transaction(async (tx) => {
    const orders = await tx.order.count({ where: { couponId: id } });
    if (orders) {
      await tx.coupon.update({ where: { id }, data: { isActive: false, deletedAt: new Date() } });
    } else {
      await tx.coupon.delete({ where: { id } });
    }
  });
  invalidateAnnouncements();
};

// ---------------------------------------------------------------------------
// Public
// ---------------------------------------------------------------------------
const loadAnnouncementRows = async (): Promise<AnnouncementRow[]> => {
  if (announcementCache && announcementCache.until > Date.now()) return announcementCache.rows;

  const coupons = await prisma.coupon.findMany({
    where: { deletedAt: null, isActive: true, expiresAt: { gt: new Date() } },
    orderBy: { expiresAt: 'asc' },
  });
  const usage = await usageByCoupon(coupons.map((c) => c.id));
  const rows = coupons.map((c) => ({ ...c, used: usage(c.id).used + usage(c.id).reserved }));

  announcementCache = { until: Date.now() + ANNOUNCEMENT_TTL_MS, rows };
  return rows;
};

const GetAnnouncements = async () => {
  const rows = await loadAnnouncementRows();
  const now = new Date();

  // Dates are re-checked on every read so a cached row never outlives itself.
  return rows
    .filter(
      (c) =>
        c.startsAt <= now &&
        c.expiresAt > now &&
        (c.totalUsageLimit === null || c.used < c.totalUsageLimit),
    )
    .map((c) => ({
      code: c.code,
      title: c.title,
      description: c.description,
      discountType: c.discountType,
      discountValue: Number(c.discountValue),
      minPurchaseAmount: Number(c.minPurchaseAmount),
      maxDiscountAmount: c.maxDiscountAmount === null ? null : Number(c.maxDiscountAmount),
      freeShipping: c.freeShipping,
      expiresAt: c.expiresAt,
      hasRestrictions: Boolean(
        c.applicableProductIds.length ||
          c.applicableCategoryIds.length ||
          c.excludedProductIds.length ||
          c.excludedCategoryIds.length,
      ),
    }));
};

export const CouponService = {
  CreateCoupon,
  GetAllCoupons,
  GetCouponStats,
  GetSingleCoupon,
  UpdateCoupon,
  SetCouponStatus,
  DeleteCoupon,
  GetAnnouncements,
};

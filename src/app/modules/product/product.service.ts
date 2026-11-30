import { randomBytes } from 'crypto';
import httpStatus from 'http-status';
import { DiscountType, Prisma, ProductStatus } from '@prisma/client';
import prisma from '../../utils/prisma';
import AppError from '../../errors/AppError';
import calculatePagination, { PaginationOptions } from '../../utils/pagination';
import { sendImageToCloudinary } from '../../utils/sendImageToCloudinary';
import { describePrice, summarizeProduct } from '../../utils/pricing';
import { toMinor } from '../../utils/money';
import {
  CreateProductPayload,
  ProductFilters,
  UpdateProductPayload,
  VariantInput,
} from './product.interface';
import { LOW_STOCK_THRESHOLD, PRODUCT_SORT_FIELD_MAP } from './product.constant';

const slugify = (text: string) =>
  text
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, '')
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '');

const toBoolean = (val: boolean | string | undefined): boolean | undefined => {
  if (val === undefined) return undefined;
  if (typeof val === 'boolean') return val;
  return val === 'true';
};

// multipart/form-data always sends fields as strings, and validateRequest
// does not write zod's transformed output back onto req.body, so numbers
// have to be coerced here (same caveat as category.service.ts's toBoolean).
const toNumber = (val: number | string | undefined): number | undefined => {
  if (val === undefined || val === '') return undefined;
  if (typeof val === 'number') return val;
  const parsed = Number(val);
  return Number.isNaN(parsed) ? undefined : parsed;
};

const toDate = (val?: string): Date | null | undefined => {
  if (val === undefined) return undefined;
  return val === '' ? null : new Date(val);
};

type DiscountState = {
  discountEnabled: boolean;
  discountType: DiscountType | null;
  discountValue: number | null;
  discountStartsAt: Date | null;
  discountEndsAt: Date | null;
};

// Validates the discount as it will be stored (request merged over the current
// values), against the cheapest price it could be applied to.
const assertValidDiscount = (discount: DiscountState, basePrices: number[]) => {
  const { discountEnabled, discountType, discountValue, discountStartsAt, discountEndsAt } =
    discount;
  if (!discountEnabled) return;

  const fail = (message: string): never => {
    throw new AppError(httpStatus.BAD_REQUEST, message);
  };

  if (!discountType) fail('Select a discount type');
  if (!discountValue || discountValue <= 0) fail('Discount value must be greater than 0');
  if (discountType === DiscountType.PERCENTAGE && discountValue! > 100) {
    fail('Percentage discount cannot exceed 100');
  }
  if (
    discountType === DiscountType.FIXED &&
    toMinor(discountValue) > Math.min(...basePrices.map((price) => toMinor(price)))
  ) {
    fail('Fixed discount cannot exceed the product price (including the cheapest variant)');
  }
  if (discountStartsAt && discountEndsAt && discountEndsAt <= discountStartsAt) {
    fail('Discount end date must be after the start date');
  }
};

const parseTags = (tags?: string): string[] | undefined => {
  if (tags === undefined) return undefined;
  return tags
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean);
};

const isValidStock = (stock: unknown) =>
  stock === undefined || (typeof stock === 'number' && Number.isInteger(stock) && stock >= 0);

const parseVariants = (variants?: string): VariantInput[] | undefined => {
  if (variants === undefined) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(variants);
  } catch {
    throw new AppError(httpStatus.BAD_REQUEST, 'Variants must be valid JSON');
  }

  if (!Array.isArray(parsed)) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Variants must be an array');
  }

  parsed.forEach((variant, index) => {
    if (
      !variant ||
      typeof variant.sizeId !== 'string' ||
      typeof variant.colorId !== 'string' ||
      typeof variant.price !== 'number'
    ) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        `Variant at index ${index} must include sizeId, colorId and price`,
      );
    }
    if (!Number.isFinite(variant.price) || variant.price <= 0) {
      throw new AppError(httpStatus.BAD_REQUEST, 'Variant price must be greater than 0');
    }
    if (!isValidStock(variant.stock)) {
      throw new AppError(httpStatus.BAD_REQUEST, 'Variant stock must be a whole number, 0 or more');
    }
  });

  return parsed as VariantInput[];
};

// SKUs are always generated server-side; any client-sent value is ignored.
// Random suffix + DB check (+ unique constraint as final guard) keeps them collision-safe.
const generateVariantSkus = async (productSlug: string, count: number): Promise<string[]> => {
  const prefix = productSlug.replace(/[^a-z0-9]/gi, '').slice(0, 6).toUpperCase() || 'PRD';
  const skus = new Set<string>();

  while (skus.size < count) {
    const candidates = new Set<string>();
    while (skus.size + candidates.size < count) {
      const candidate = `${prefix}-${randomBytes(4).toString('hex').toUpperCase()}`;
      if (!skus.has(candidate)) candidates.add(candidate);
    }
    const taken = await prisma.productVariant.findMany({
      where: { sku: { in: [...candidates] } },
      select: { sku: true },
    });
    const takenSet = new Set(taken.map((t) => t.sku));
    candidates.forEach((c) => {
      if (!takenSet.has(c)) skus.add(c);
    });
  }

  return [...skus];
};

const parseIdArray = (value?: string): string[] | undefined => {
  if (value === undefined) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new AppError(httpStatus.BAD_REQUEST, 'Expected a JSON array of ids');
  }

  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Expected a JSON array of ids');
  }

  return parsed;
};

const assertSizesAndColorsExist = async (variants: VariantInput[]) => {
  if (!variants.length) return;

  const sizeIds = [...new Set(variants.map((v) => v.sizeId))];
  const colorIds = [...new Set(variants.map((v) => v.colorId))];

  const [sizes, colors] = await Promise.all([
    prisma.size.findMany({ where: { id: { in: sizeIds } }, select: { id: true } }),
    prisma.color.findMany({ where: { id: { in: colorIds } }, select: { id: true } }),
  ]);

  const foundSizeIds = new Set(sizes.map((s) => s.id));
  const foundColorIds = new Set(colors.map((c) => c.id));

  const missingSize = sizeIds.find((id) => !foundSizeIds.has(id));
  if (missingSize) {
    throw new AppError(httpStatus.BAD_REQUEST, `No size found with id ${missingSize}`);
  }

  const missingColor = colorIds.find((id) => !foundColorIds.has(id));
  if (missingColor) {
    throw new AppError(httpStatus.BAD_REQUEST, `No color found with id ${missingColor}`);
  }
};

const uploadImages = async (files?: Express.Multer.File[]): Promise<string[]> => {
  if (!files || !files.length) return [];
  return Promise.all(files.map((file) => sendImageToCloudinary(file.path, file.filename)));
};

const buildWhere = (filters: ProductFilters): Prisma.ProductWhereInput => {
  const andConditions: Prisma.ProductWhereInput[] = [];

  if (filters.searchTerm) {
    andConditions.push({
      OR: [
        { name: { contains: filters.searchTerm, mode: 'insensitive' } },
        { sku: { contains: filters.searchTerm, mode: 'insensitive' } },
        { slug: { contains: filters.searchTerm, mode: 'insensitive' } },
      ],
    });
  }

  if (filters.categoryIds) {
    const ids = filters.categoryIds.split(',').map((id) => id.trim()).filter(Boolean);
    if (ids.length) andConditions.push({ categoryId: { in: ids } });
  } else if (filters.category) {
    andConditions.push({ categoryId: filters.category });
  }

  if (filters.colorIds) {
    const ids = filters.colorIds.split(',').map((id) => id.trim()).filter(Boolean);
    if (ids.length) {
      andConditions.push({
        variants: { some: { colorId: { in: ids }, isActive: true } },
      });
    }
  }

  if (filters.sizeIds) {
    const ids = filters.sizeIds.split(',').map((id) => id.trim()).filter(Boolean);
    if (ids.length) {
      andConditions.push({
        variants: { some: { sizeId: { in: ids }, isActive: true } },
      });
    }
  }

  if (toBoolean(filters.onSale)) {
    const now = new Date();
    andConditions.push({
      discountEnabled: true,
      discountValue: { gt: 0 },
      AND: [
        { OR: [{ discountStartsAt: null }, { discountStartsAt: { lte: now } }] },
        { OR: [{ discountEndsAt: null }, { discountEndsAt: { gt: now } }] },
      ],
    });
  }

  if (filters.status) {
    andConditions.push({ status: filters.status as ProductStatus });
  }

  if (filters.featured !== undefined) {
    andConditions.push({ isFeatured: toBoolean(filters.featured) });
  }

  if (filters.tags) {
    andConditions.push({
      tags: { hasSome: filters.tags.split(',').map((tag) => tag.trim()).filter(Boolean) },
    });
  }

  if (filters.startDate || filters.endDate) {
    andConditions.push({
      createdAt: {
        ...(filters.startDate ? { gte: new Date(filters.startDate) } : {}),
        ...(filters.endDate ? { lte: new Date(filters.endDate) } : {}),
      },
    });
  }

  return andConditions.length ? { AND: andConditions } : {};
};

const productIncludes = {
  category: true,
  images: { orderBy: { sortOrder: 'asc' as const } },
  // A fixed order: without it rows move after updates, and with them the
  // colour and price a product page opens on.
  variants: {
    include: { size: true, color: true },
    orderBy: [{ createdAt: 'asc' as const }, { sku: 'asc' as const }],
  },
};

// Adds server-calculated prices. salePrice in responses is the price after an
// active discount (null otherwise), so existing readers stay correct.
const withPricing = (
  product: Prisma.ProductGetPayload<{ include: typeof productIncludes }>,
) => {
  const now = new Date();
  const listPrice = describePrice(product.regularPrice, product, now);

  return {
    ...product,
    salePrice: listPrice.hasDiscount ? listPrice.finalPrice : null,
    ...summarizeProduct(product, now),
    variants: product.variants.map((variant) => ({
      ...variant,
      pricing: describePrice(variant.price, product, now),
    })),
  };
};

// Shoppers never see what the store paid for an item.
const present = (
  product: Prisma.ProductGetPayload<{ include: typeof productIncludes }>,
  isAdmin: boolean,
) => {
  const priced = withPricing(product);
  if (isAdmin) return priced;
  const { costPrice: _cost, ...publicFields } = priced;
  return publicFields;
};

const PUBLIC_PAGE_LIMIT = 100;

const priceFields = {
  id: true,
  name: true,
  createdAt: true,
  isFeatured: true,
  regularPrice: true,
  stockQuantity: true,
  discountEnabled: true,
  discountType: true,
  discountValue: true,
  discountStartsAt: true,
  discountEndsAt: true,
  variants: { select: { price: true, stock: true, isActive: true } },
} satisfies Prisma.ProductSelect;

const matchesStock = (stock: number, status?: string) => {
  if (status === 'OUT_OF_STOCK') return stock <= 0;
  if (status === 'LOW_STOCK') return stock > 0 && stock <= LOW_STOCK_THRESHOLD;
  if (status === 'IN_STOCK') return stock > 0;
  return true;
};

/**
 * Price and stock depend on discount dates and variants, which the database
 * cannot sort or filter on directly. This reads only the columns needed, applies
 * the same pricing rules as checkout, and returns the ids of the matches in order.
 */
const findByPriceOrStock = async (
  where: Prisma.ProductWhereInput,
  filters: ProductFilters,
  sort: string,
  order: string,
) => {
  const now = new Date();
  const rows = await prisma.product.findMany({
    where,
    select: priceFields,
    orderBy: sort === 'name' ? { name: order === 'asc' ? 'asc' : 'desc' } : { createdAt: 'desc' },
  });
  const min = filters.minPrice ? Number(filters.minPrice) : undefined;
  const max = filters.maxPrice ? Number(filters.maxPrice) : undefined;

  const matches = rows
    .map((row) => ({ row, ...summarizeProduct(row, now) }))
    .filter(
      ({ pricing, availableStock }) =>
        (min === undefined || Number.isNaN(min) || pricing.finalPrice >= min) &&
        (max === undefined || Number.isNaN(max) || pricing.finalPrice <= max) &&
        matchesStock(availableStock, filters.stockStatus),
    );

  const direction = order === 'asc' ? 1 : -1;
  if (sort === 'price') {
    matches.sort((a, b) => direction * (a.pricing.finalPrice - b.pricing.finalPrice));
  } else if (sort === 'featured') {
    matches.sort((a, b) => Number(b.row.isFeatured) - Number(a.row.isFeatured));
  } else if (sort === 'createdAt') {
    matches.sort((a, b) => direction * (a.row.createdAt.getTime() - b.row.createdAt.getTime()));
  }

  return matches.map(({ row }) => row.id);
};

const CreateProduct = async (
  payload: CreateProductPayload,
  files?: Express.Multer.File[],
) => {
  const slug = slugify(payload.slug || payload.name);

  const category = await prisma.category.findUnique({ where: { id: payload.categoryId } });
  if (!category) {
    throw new AppError(httpStatus.NOT_FOUND, 'No category found with this id');
  }

  const isProductExists = await prisma.product.findFirst({
    where: {
      OR: [{ slug }, ...(payload.sku ? [{ sku: payload.sku }] : [])],
    },
  });
  if (isProductExists) {
    throw new AppError(httpStatus.CONFLICT, 'Product already exists');
  }

  const tags = parseTags(payload.tags) ?? [];
  const variants = parseVariants(payload.variants) ?? [];
  await assertSizesAndColorsExist(variants);

  const discount: DiscountState = {
    discountEnabled: toBoolean(payload.discountEnabled) ?? false,
    discountType: payload.discountType ?? null,
    discountValue: toNumber(payload.discountValue) ?? null,
    discountStartsAt: toDate(payload.discountStartsAt) ?? null,
    discountEndsAt: toDate(payload.discountEndsAt) ?? null,
  };
  const activeVariantPrices = variants
    .filter((v) => toBoolean(v.isActive) ?? true)
    .map((v) => v.price);
  assertValidDiscount(
    discount,
    activeVariantPrices.length
      ? activeVariantPrices
      : [toNumber(payload.regularPrice) as number],
  );

  const variantSkus = await generateVariantSkus(slug, variants.length);

  const imageUrls = await uploadImages(files);

  const created = await prisma.product.create({
    data: {
      ...discount,
      name: payload.name,
      slug,
      description: payload.description,
      categoryId: payload.categoryId,
      sku: payload.sku,
      regularPrice: toNumber(payload.regularPrice) as number,
      costPrice: toNumber(payload.costPrice),
      stockQuantity: toNumber(payload.stockQuantity) ?? 0,
      tags,
      status: payload.status ?? ProductStatus.DRAFT,
      isFeatured: toBoolean(payload.isFeatured) ?? false,
      seoTitle: payload.seoTitle,
      seoDescription: payload.seoDescription,
      images: {
        create: imageUrls.map((url, index) => ({ url, sortOrder: index })),
      },
      variants: {
        create: variants.map((variant, index) => ({
          sizeId: variant.sizeId,
          colorId: variant.colorId,
          sku: variantSkus[index],
          price: variant.price,
          stock: variant.stock ?? 0,
          isActive: toBoolean(variant.isActive) ?? true,
        })),
      },
    },
    include: productIncludes,
  });

  return withPricing(created);
};

const GetAllProducts = async (
  filters: ProductFilters,
  options: PaginationOptions,
  isAdmin = false,
) => {
  const pagination = calculatePagination(options);
  const { page, sort, order } = pagination;
  const limit = isAdmin ? pagination.limit : Math.min(pagination.limit, PUBLIC_PAGE_LIMIT);
  const skip = (page - 1) * limit;
  // Drafts and inactive products exist only for administrators.
  const visible = isAdmin ? filters : { ...filters, status: ProductStatus.ACTIVE };
  if (
    visible.status &&
    !Object.values(ProductStatus).includes(visible.status as ProductStatus)
  ) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Unknown product status');
  }
  const where = buildWhere(visible);
  const meta = (total: number) => ({
    page,
    limit,
    total,
    totalPage: Math.ceil(total / limit) || 1,
  });

  if (
    sort === 'price' ||
    filters.minPrice ||
    filters.maxPrice ||
    filters.stockStatus
  ) {
    const ids = await findByPriceOrStock(where, filters, sort, order);
    const pageIds = ids.slice(skip, skip + limit);
    const rows = await prisma.product.findMany({
      where: { id: { in: pageIds } },
      include: productIncludes,
    });
    const byId = new Map(rows.map((row) => [row.id, row]));

    return {
      meta: meta(ids.length),
      data: pageIds.flatMap((id) => {
        const row = byId.get(id);
        return row ? [present(row, isAdmin)] : [];
      }),
    };
  }

  const orderBy: Prisma.ProductOrderByWithRelationInput | Prisma.ProductOrderByWithRelationInput[] =
    sort === 'featured'
      ? [{ isFeatured: 'desc' }, { createdAt: 'desc' }]
      : { [PRODUCT_SORT_FIELD_MAP[sort] ?? 'createdAt']: order === 'asc' ? 'asc' : 'desc' };

  const [products, total] = await Promise.all([
    prisma.product.findMany({
      where,
      skip,
      take: limit,
      orderBy,
      include: productIncludes,
    }),
    prisma.product.count({ where }),
  ]);

  return {
    meta: meta(total),
    data: products.map((product) => present(product, isAdmin)),
  };
};

const GetPriceRange = async () => {
  const now = new Date();
  const rows = await prisma.product.findMany({
    where: { status: ProductStatus.ACTIVE },
    select: priceFields,
  });
  const prices = rows.map((row) => summarizeProduct(row, now).pricing.finalPrice);

  return {
    min: prices.length ? Math.min(...prices) : 0,
    max: prices.length ? Math.max(...prices) : 0,
  };
};

const GetSingleProduct = async (idOrSlug: string, isAdmin = false) => {
  const product = await prisma.product.findFirst({
    where: {
      OR: [{ id: idOrSlug }, { slug: idOrSlug }],
      ...(isAdmin ? {} : { status: ProductStatus.ACTIVE }),
    },
    include: productIncludes,
  });

  if (!product) {
    throw new AppError(httpStatus.NOT_FOUND, 'No product found with this id or slug');
  }

  return present(product, isAdmin);
};

const UpdateProduct = async (
  id: string,
  payload: UpdateProductPayload,
  files?: Express.Multer.File[],
) => {
  const existingProduct = await prisma.product.findUnique({
    where: { id },
    include: { images: true, variants: true },
  });

  if (!existingProduct) {
    throw new AppError(httpStatus.NOT_FOUND, 'No product found with this id');
  }

  if (payload.categoryId) {
    const category = await prisma.category.findUnique({ where: { id: payload.categoryId } });
    if (!category) {
      throw new AppError(httpStatus.NOT_FOUND, 'No category found with this id');
    }
  }

  const slug = payload.slug || payload.name ? slugify(payload.slug || payload.name!) : undefined;

  if (slug || payload.sku) {
    const isDuplicate = await prisma.product.findFirst({
      where: {
        id: { not: id },
        OR: [...(slug ? [{ slug }] : []), ...(payload.sku ? [{ sku: payload.sku }] : [])],
      },
    });
    if (isDuplicate) {
      throw new AppError(httpStatus.CONFLICT, 'Product already exists');
    }
  }

  const tags = parseTags(payload.tags);
  const variants = parseVariants(payload.variants);
  if (variants) {
    await assertSizesAndColorsExist(variants);
    const own = new Set(existingProduct.variants.map((v) => v.id));
    if (variants.some((v) => v.id && !own.has(v.id))) {
      throw new AppError(httpStatus.BAD_REQUEST, 'A variant does not belong to this product');
    }
  }
  const newVariantCount = variants?.filter((v) => !v.id).length ?? 0;
  const newVariantSkus = newVariantCount
    ? await generateVariantSkus(slug ?? existingProduct.slug, newVariantCount)
    : [];
  const removeImageIds = parseIdArray(payload.removeImageIds) ?? [];
  const removeVariantIds = parseIdArray(payload.removeVariantIds) ?? [];

  const pick = <V>(next: V | undefined, current: V): V => (next === undefined ? current : next);
  const discount: DiscountState = {
    discountEnabled: pick(toBoolean(payload.discountEnabled), existingProduct.discountEnabled),
    discountType: pick(payload.discountType, existingProduct.discountType),
    discountValue: pick(
      toNumber(payload.discountValue),
      existingProduct.discountValue === null ? null : Number(existingProduct.discountValue),
    ),
    discountStartsAt: pick(toDate(payload.discountStartsAt), existingProduct.discountStartsAt),
    discountEndsAt: pick(toDate(payload.discountEndsAt), existingProduct.discountEndsAt),
  };
  // Active variant prices as they will be after this update.
  const nextVariantPrices = [
    ...existingProduct.variants
      .filter(
        (v) =>
          v.isActive &&
          !removeVariantIds.includes(v.id) &&
          !variants?.some((next) => next.id === v.id),
      )
      .map((v) => Number(v.price)),
    ...(variants ?? []).filter((v) => toBoolean(v.isActive) ?? true).map((v) => v.price),
  ];
  assertValidDiscount(
    discount,
    nextVariantPrices.length
      ? nextVariantPrices
      : [toNumber(payload.regularPrice) ?? Number(existingProduct.regularPrice)],
  );

  const newImageUrls = await uploadImages(files);

  const maxSortOrder = existingProduct.images.reduce(
    (max, image) => Math.max(max, image.sortOrder),
    -1,
  );

  const updated = await prisma.$transaction(async (tx) => {
    if (removeImageIds.length) {
      await tx.productImage.deleteMany({ where: { id: { in: removeImageIds }, productId: id } });
    }

    if (newImageUrls.length) {
      await tx.productImage.createMany({
        data: newImageUrls.map((url, index) => ({
          productId: id,
          url,
          sortOrder: maxSortOrder + 1 + index,
        })),
      });
    }

    if (removeVariantIds.length) {
      await tx.productVariant.deleteMany({ where: { id: { in: removeVariantIds }, productId: id } });
    }

    if (variants) {
      for (const variant of variants) {
        if (variant.id) {
          await tx.productVariant.update({
            where: { id: variant.id },
            data: {
              sizeId: variant.sizeId,
              colorId: variant.colorId,
              price: variant.price,
              // Omitted means "leave as is", so saving an edit never undoes
              // sales made while the form was open.
              stock: variant.stock,
              isActive: toBoolean(variant.isActive) ?? true,
            },
          });
        } else {
          await tx.productVariant.create({
            data: {
              productId: id,
              sizeId: variant.sizeId,
              colorId: variant.colorId,
              sku: newVariantSkus.shift() as string,
              price: variant.price,
              stock: variant.stock ?? 0,
              isActive: toBoolean(variant.isActive) ?? true,
            },
          });
        }
      }
    }

    return tx.product.update({
      where: { id },
      data: {
        ...discount,
        name: payload.name,
        slug,
        description: payload.description,
        categoryId: payload.categoryId,
        sku: payload.sku,
        regularPrice: toNumber(payload.regularPrice),
        costPrice: toNumber(payload.costPrice),
        stockQuantity: toNumber(payload.stockQuantity),
        tags,
        status: payload.status,
        isFeatured: toBoolean(payload.isFeatured),
        seoTitle: payload.seoTitle,
        seoDescription: payload.seoDescription,
      },
      include: productIncludes,
    });
  }, { timeout: 20000, maxWait: 10000 });

  return withPricing(updated);
};

const DeleteProduct = async (id: string) => {
  const isProductExists = await prisma.product.findUnique({ where: { id } });

  if (!isProductExists) {
    throw new AppError(httpStatus.NOT_FOUND, 'No product found with this id');
  }

  await prisma.product.delete({ where: { id } });
};

export const ProductService = {
  CreateProduct,
  GetAllProducts,
  GetPriceRange,
  GetSingleProduct,
  UpdateProduct,
  DeleteProduct,
};

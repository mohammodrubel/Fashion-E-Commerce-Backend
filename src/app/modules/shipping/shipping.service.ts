import httpStatus from 'http-status';
import prisma from '../../utils/prisma';
import AppError from '../../errors/AppError';

type ShippingPayload = {
  name: string;
  zone: string;
  price: number;
  estimatedDays?: string | null;
  isActive?: boolean;
  sortOrder?: number;
};

const orderBy = [{ sortOrder: 'asc' as const }, { createdAt: 'asc' as const }];

// Explicit field list: request bodies are not stripped by validateRequest.
const toData = (payload: Partial<ShippingPayload>) => ({
  name: payload.name?.trim(),
  zone: payload.zone?.trim(),
  price: payload.price,
  estimatedDays: payload.estimatedDays,
  isActive: payload.isActive,
  sortOrder: payload.sortOrder,
});

const findExisting = async (id: string) => {
  const method = await prisma.shippingMethod.findUnique({ where: { id } });
  if (!method) {
    throw new AppError(httpStatus.NOT_FOUND, 'No shipping method found with this id');
  }
  return method;
};

const CreateShippingMethod = async (payload: ShippingPayload) =>
  prisma.shippingMethod.create({
    data: { ...toData(payload), name: payload.name.trim(), zone: payload.zone.trim(), price: payload.price },
  });

const GetActiveShippingMethods = async () =>
  prisma.shippingMethod.findMany({ where: { isActive: true }, orderBy });

const GetAllShippingMethods = async () => prisma.shippingMethod.findMany({ orderBy });

const UpdateShippingMethod = async (id: string, payload: Partial<ShippingPayload>) => {
  await findExisting(id);
  return prisma.shippingMethod.update({ where: { id }, data: toData(payload) });
};

const DeleteShippingMethod = async (id: string) => {
  await findExisting(id);
  await prisma.shippingMethod.delete({ where: { id } });
};

export const ShippingService = {
  CreateShippingMethod,
  GetActiveShippingMethods,
  GetAllShippingMethods,
  UpdateShippingMethod,
  DeleteShippingMethod,
};

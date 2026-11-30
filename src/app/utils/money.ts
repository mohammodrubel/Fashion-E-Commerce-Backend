import { Prisma } from '@prisma/client';

// All price arithmetic is done in integer paisa so rounding is exact and
// consistent. Convert at the edges only.
export type MoneyInput = Prisma.Decimal | number | string | null | undefined;

export const toMinor = (value: MoneyInput): number =>
  value === null || value === undefined ? 0 : Math.round(Number(value) * 100);

export const fromMinor = (minor: number): number => minor / 100;

// Percentage of an amount, rounded half-up to a whole paisa. `percent` may have
// two decimals (12.50).
export const percentOf = (amountMinor: number, percent: MoneyInput): number =>
  Math.round((amountMinor * toMinor(percent)) / 10000);

export const formatTaka = (value: MoneyInput): string =>
  `৳${Number(value ?? 0).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

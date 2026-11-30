import bcrypt from 'bcrypt';
import prisma from '../src/app/utils/prisma';
import { Role } from '@prisma/client';

const ADMIN_NAME = process.env.SEED_ADMIN_NAME || 'Admin';
const ADMIN_EMAIL = process.env.SEED_ADMIN_EMAIL || 'admin@fashion.com';
// No default: a password published in the source code protects nothing.
const ADMIN_PASSWORD = process.env.SEED_ADMIN_PASSWORD ?? '';

const seedAdmin = async () => {
  if (ADMIN_PASSWORD.length < 12) {
    const existing = await prisma.user.findUnique({ where: { email: ADMIN_EMAIL } });
    if (existing) {
      console.log(`Admin already exists: ${ADMIN_EMAIL}`);
      return;
    }
    throw new Error('Set SEED_ADMIN_PASSWORD (12 characters or more) to create the admin');
  }

  const saltRounds = Number(process.env.BCRYPT_SALT_ROUNDS) || 10;
  const passwordHash = await bcrypt.hash(ADMIN_PASSWORD, saltRounds);

  // update is empty on purpose: re-running the seed never overwrites an
  // existing admin's password.
  await prisma.user.upsert({
    where: { email: ADMIN_EMAIL },
    update: {},
    create: {
      name: ADMIN_NAME,
      email: ADMIN_EMAIL,
      passwordHash,
      role: Role.ADMIN,
      isActive: true,
    },
  });
  console.log(`Admin ready: ${ADMIN_EMAIL}`);
};

const main = async () => {
  try {
    await seedAdmin();
    console.log('Seed completed');
  } catch (error) {
    console.error('Seed failed:', error);
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
};

main();

/**
 * FILE PURPOSE:
 * Database teardown and administrative reset maintenance script.
 *
 * MAIN RESPONSIBILITY:
 * Safely wipes all MongoDB collections (including GridFS roohaeImages.files and roohaeImages.chunks)
 * in non-production environments and re-seeds a fresh administrator account.
 *
 * CONNECTED SYSTEMS:
 * - MongoDB (drops all collections)
 * - apps/api/src/modules/users/user.model.ts (re-creates root admin)
 */

import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { connectDatabase, disconnectDatabase } from '../config/database';
import { env, isProd } from '../config/env';
import { logger } from '../lib/logger';
import { UserModel } from '../modules/users/user.model';

async function main(): Promise<void> {
  if (isProd) {
    logger.fatal('Refusing to reset a production database');
    process.exit(1);
  }

  await connectDatabase();

  const collections = await mongoose.connection.db!.listCollections().toArray();
  for (const { name } of collections) {
    await mongoose.connection.db!.dropCollection(name);
    logger.info(`Dropped collection: ${name}`);
  }

  const admin = await UserModel.create({
    name: env.SEED_ADMIN_NAME,
    email: env.SEED_ADMIN_EMAIL,
    passwordHash: await bcrypt.hash(env.SEED_ADMIN_PASSWORD, 12),
    role: 'admin',
  });
  logger.info(`Recreated admin account: ${admin.email}`);

  await disconnectDatabase();
  logger.info('✅ Reset complete — database contains only the admin account');
}

main().catch((err) => {
  logger.fatal({ err }, 'Reset failed');
  process.exit(1);
});

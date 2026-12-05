/**
 * FILE PURPOSE:
 * Environment variable schema validation and typed configuration export.
 *
 * MAIN RESPONSIBILITY:
 * Loads process.env using dotenv, validates required secrets (MongoDB URI, JWT secrets)
 * using Zod, and exports an immutable typed env object. All binary media and fonts
 * persist exclusively in MongoDB GridFS using the active Mongoose connection.
 *
 * CONNECTED SYSTEMS:
 * - Entire apps/api codebase (consumes env.* for configuration)
 */

import 'dotenv/config';
import { z } from 'zod';

// ENVIRONMENT VALIDATION SCHEMA:
// Enforces presence and structure of all server environment variables on startup.
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  API_BASE_URL: z.string().url().default('http://localhost:4000'),
  CORS_ORIGINS: z
    .string()
    .default('http://localhost:3000,http://localhost:3001')
    .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean)),

  MONGODB_URI: z.string().min(1, 'MONGODB_URI is required'),

  JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must be at least 32 chars'),
  JWT_REFRESH_SECRET: z.string().min(32, 'JWT_REFRESH_SECRET must be at least 32 chars'),
  JWT_ACCESS_TTL: z.string().default('15m'),
  JWT_REFRESH_TTL: z.string().default('30d'),

  SEED_ADMIN_EMAIL: z.string().email().default('admin@roohae.com'),
  SEED_ADMIN_PASSWORD: z.string().min(8).default('Admin@12345'),
  SEED_ADMIN_NAME: z.string().default('Roohae Admin'),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  // eslint-disable-next-line no-console
  console.error('❌ Invalid environment configuration:');
  for (const issue of parsed.error.issues) {
    // eslint-disable-next-line no-console
    console.error(`  - ${issue.path.join('.')}: ${issue.message}`);
  }
  process.exit(1);
}

export const env = parsed.data;
export const isProd = env.NODE_ENV === 'production';

// Ensure production frontend origins are always allowed without wildcard credentials.
if (isProd) {
  for (const origin of ['https://roohae.com', 'https://www.roohae.com']) {
    if (!env.CORS_ORIGINS.includes(origin)) {
      env.CORS_ORIGINS.push(origin);
    }
  }
}

import 'dotenv/config';
import mongoose from 'mongoose';
import { env } from '../config/env';
import { runTemplateVersionMigration } from '../modules/templates/version-migration';

async function main() {
  const execute = process.argv.includes('--execute');
  await mongoose.connect(env.MONGODB_URI);
  try {
    const report = await runTemplateVersionMigration({ dryRun: !execute });
    console.log(JSON.stringify(report, null, 2));
    if (report.errors.length > 0) {
      process.exitCode = 1;
    }
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

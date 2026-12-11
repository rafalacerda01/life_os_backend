import { commercialIdentity, createPostgresPool } from '../src/postgres-config.mjs';
import { grantCommercialRuntime, migrateCommercial } from '../src/postgres-migrations.mjs';

let migrationPool;
try {
  const identity = commercialIdentity(process.env.LIFE_OS_COMMERCIAL_ENVIRONMENT,
    process.env.LIFE_OS_COMMERCIAL_GENERATION);
  migrationPool = createPostgresPool({ url: process.env.LIFE_OS_COMMERCIAL_MIGRATION_URL, max: 1 });
  const result = await migrateCommercial(migrationPool, identity);
  const runtimeRole = process.env.LIFE_OS_COMMERCIAL_RUNTIME_ROLE;
  if (runtimeRole) await grantCommercialRuntime(migrationPool, runtimeRole);
  process.stdout.write(JSON.stringify({ ...result, runtimeGrantsApplied: Boolean(runtimeRole) }) + '\n');
} catch {
  process.stderr.write('Commercial migration failed. Check the isolated operator logs and configuration.\n');
  process.exitCode = 1;
} finally {
  await migrationPool?.end();
}

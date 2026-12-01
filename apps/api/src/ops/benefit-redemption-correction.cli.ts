import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '../database/schema/index.js';
import { BenefitRedemptionCorrectionService, correctionManifest } from '../modules/field-operations/benefit-redemption-correction.service.js';

async function main() {
  const [mode, file, ...extra] = process.argv.slice(2);
  if (!file || extra.length || !['preview', 'apply'].includes(mode ?? '')) throw new Error('BENEFIT_CORRECTION_USAGE');
  if (!process.env.DATABASE_URL) throw new Error('BENEFIT_CORRECTION_NO_DATABASE');
  const manifest = correctionManifest.safeParse(JSON.parse(await readFile(file, 'utf8')));
  if (!manifest.success) throw new Error('BENEFIT_CORRECTION_INVALID_MANIFEST');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 5000,
    application_name: 'grabit-benefit-correction' });
  try {
    const service = new BenefitRedemptionCorrectionService(drizzle(pool, { schema }));
    console.log(JSON.stringify(mode === 'apply' ? await service.correct(manifest.data) : await service.preview(manifest.data)));
  } finally { await pool.end(); }
}

void main().catch(error => {
  console.error(error instanceof Error && /^BENEFIT_CORRECTION_[A-Z_]+$/.test(error.message) ? error.message : 'BENEFIT_CORRECTION_FAILED');
  process.exitCode = 1;
});

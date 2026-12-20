/* global console, process */
/**
 * Generate `src/modules/projection/readModelColumns.generated.ts` from the factory's
 * `readModel.READ_MODEL_COLUMNS`.
 *
 * WHY GENERATED RATHER THAN HAND-WRITTEN. `TABLE_META` used to restate the factory's column list by
 * hand, and `deltaApplier` writes ONLY the columns that list names — so a column the factory emits
 * and this list lacks is filtered out silently, with no error and no log line. Measured 2026-09-08:
 * six `origin_*` columns (two on `tournaments`, four on `draws`) were being discarded on arrival,
 * and `tableMeta.spec` could not see it, because that spec compares this list against THIS repo's
 * migrations — both sides agreed with each other while disagreeing with the producer.
 *
 * WHY GENERATED RATHER THAN IMPORTED. The factory is a devDependency here, not a runtime one:
 * importing it in `tableMeta.ts` would load a 3.6 MB bundle at boot into a service that otherwise
 * carries eleven runtime dependencies, purely to read a constant. Generating keeps the single
 * source of truth and ships nothing.
 *
 * The `--check` mode is the point. It fails when the committed file no longer matches the installed
 * factory, which is what turns a silent drop into a red build. Mirrors the factory's own
 * `generateEnumConstants.mjs --check` / `generateEngineMethods.mjs --check`.
 *
 *   node scripts/generateReadModelColumns.mjs           # write
 *   node scripts/generateReadModelColumns.mjs --check   # fail if stale
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const OUT = path.join(process.cwd(), 'src', 'modules', 'projection', 'readModelColumns.generated.ts');

const { readModel, version: bundleVersion } = require('competition-factory');
const columns = readModel?.READ_MODEL_COLUMNS;

if (!columns || typeof columns !== 'object') {
  // Fail loudly rather than emitting an empty map: an empty allow-list would make `buildUpsert`
  // reject every table, and a generator that silently produces nothing is the defect class this
  // whole file exists to close.
  console.error('generateReadModelColumns: readModel.READ_MODEL_COLUMNS not found in competition-factory.');
  console.error('  The installed factory predates the manifest. Bump it, or run `pnpm build` in ../factory.');
  process.exit(1);
}

const tables = Object.keys(columns).sort((a, b) => a.localeCompare(b));
if (!tables.length) {
  console.error('generateReadModelColumns: the manifest is empty.');
  process.exit(1);
}

// The version the BUNDLE reports, which is the code the columns were just read from. Locally the
// package resolves through the `link:` override to ../factory, whose package.json is bumped at release
// while its dist/ may still hold an older build: 8.6.0's fan-out wrote 8.5.0's columns under an 8.6.0
// header that way, and bump-factory-consumers.sh's "file names the new version" check passed. Reading
// the bundle makes a stale dist/ name its own version, so that check fails. package.json is the
// fallback for a factory that exports no version().
const factoryVersion = (() => {
  if (typeof bundleVersion === 'function') return bundleVersion();
  const entry = require.resolve('competition-factory');
  const root = entry.slice(0, entry.lastIndexOf(`${path.sep}dist${path.sep}`));
  return JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;
})();

const body = tables
  .map((table) => `  ${table}: [${columns[table].map((c) => `'${c}'`).join(', ')}],`)
  .join('\n');

const content = `// GENERATED FILE — DO NOT EDIT.
//
// Source: competition-factory \`readModel.READ_MODEL_COLUMNS\` (factory ${factoryVersion}).
// Regenerate: pnpm gen:read-model-columns
//
// The factory OWNS the read model's row shape; this repository owns the migrations and the
// primary keys. Restating the column list here by hand is what let six \`origin_*\` columns be
// dropped on arrival without an error — \`deltaApplier\` writes only the columns named here, so a
// column the producer emits and this file lacks is discarded silently.
//
// \`pnpm check:read-model-columns\` fails when this file no longer matches the installed factory.
// \`tableMeta.spec\` separately checks it against the migrations, in both directions. Together those
// two close the loop the producer used to sit outside of.

export const READ_MODEL_COLUMNS = {
${body}
} as const;

export type ReadModelTable = keyof typeof READ_MODEL_COLUMNS;
`;

const check = process.argv.includes('--check');
if (check) {
  let existing = null;
  try {
    existing = readFileSync(OUT, 'utf8');
  } catch {
    existing = null;
  }
  if (existing !== content) {
    console.error('[read-model-columns] STALE — the generated file does not match the installed factory.');
    console.error('  A column the factory emits and this file lacks is dropped silently by deltaApplier.');
    console.error('  Run: pnpm gen:read-model-columns');
    process.exit(1);
  }
  console.log(`[read-model-columns] OK (${tables.length} tables, factory ${factoryVersion})`);
} else {
  writeFileSync(OUT, content);
  console.log(`[read-model-columns] wrote ${path.relative(process.cwd(), OUT)} (${tables.length} tables, factory ${factoryVersion})`);
}

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

/**
 * ZeroFrame Build Performance Benchmark Gate (`npm run bench:perf`)
 * Enforces hard bundle size & lazy-splitting targets on EVERY build iteration so Studio never bloats!
 */

const DIST_ASSETS = path.resolve(process.cwd(), 'dist', 'assets');
const BUDGETS = {
  maxEntryJsRawKb: 240,
  maxEntryJsGzipKb: 72,
  /** Css of the first page. Every other page brings its own. */
  maxEntryCssRawKb: 72,
  requiredLazyChunks: ['SettingsPage', 'ReelBuilderView', 'MatchReelsModal', 'SetupWayfinderModal', 'StreamExtensionPanel', 'SquadHubView', 'WayfinderSpotlightOverlay'],
};

if (!fs.existsSync(DIST_ASSETS)) {
  console.error('dist/assets not found — run `npm run build` first.');
  process.exit(1);
}

const files = fs.readdirSync(DIST_ASSETS);
let totalCssRaw = 0;
let entryJsFile = '';
let entryJsRaw = 0;
let entryJsGzip = 0;
const jsChunks = [];

for (const f of files) {
  const full = path.join(DIST_ASSETS, f);
  const buf = fs.readFileSync(full);
  const rawKb = buf.byteLength / 1024;
  const gzipKb = zlib.gzipSync(buf).byteLength / 1024;
  if (f.endsWith('.css')) {
    if (/^App-/.test(f)) totalCssRaw += rawKb;
  } else if (f.endsWith('.js')) {
    jsChunks.push({ name: f, rawKb, gzipKb });
    if (/^App-.*\.js$/.test(f)) {
      entryJsFile = f;
      entryJsRaw = rawKb;
      entryJsGzip = gzipKb;
    }
  }
}

jsChunks.sort((a, b) => b.rawKb - a.rawKb);
console.log('=== ZeroFrame Studio Performance Benchmark ===');
console.log(`Initial App Entry (${entryJsFile}): ${entryJsRaw.toFixed(1)} KB raw | ${entryJsGzip.toFixed(1)} KB gzip`);
console.log(`First CSS: ${totalCssRaw.toFixed(1)} KB raw`);
console.log('Top JS Chunks:');
for (const c of jsChunks.slice(0, 8)) {
  console.log(`  - ${c.name.padEnd(42)} ${c.rawKb.toFixed(1).padStart(7)} KB raw | ${c.gzipKb.toFixed(1).padStart(6)} KB gzip`);
}

let failed = false;
if (entryJsRaw > BUDGETS.maxEntryJsRawKb) {
  console.error(`FAIL: Entry JS ${entryJsRaw.toFixed(1)} KB > budget ${BUDGETS.maxEntryJsRawKb} KB`);
  failed = true;
}
if (entryJsGzip > BUDGETS.maxEntryJsGzipKb) {
  console.error(`FAIL: Entry JS gzip ${entryJsGzip.toFixed(1)} KB > budget ${BUDGETS.maxEntryJsGzipKb} KB`);
  failed = true;
}
if (totalCssRaw > BUDGETS.maxEntryCssRawKb) {
  console.error(`FAIL: First CSS ${totalCssRaw.toFixed(1)} KB > budget ${BUDGETS.maxEntryCssRawKb} KB`);
  failed = true;
}
for (const reqChunk of BUDGETS.requiredLazyChunks) {
  const found = jsChunks.some((c) => c.name.includes(reqChunk));
  if (!found) {
    console.error(`FAIL: Expected lazy chunk containing "${reqChunk}" was NOT split out!`);
    failed = true;
  }
}

if (failed) {
  process.exit(1);
}
console.log('PASS: All Studio build performance & lazy-splitting budgets met!');

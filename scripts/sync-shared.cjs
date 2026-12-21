#!/usr/bin/env node
/**
 * Sync or verify shared/*.js mirrors across cloudfunctions/, admin-web/, and customer-web/.
 * Usage:
 *   node scripts/sync-shared.cjs          # copy sources -> mirrors and verify SHA-256
 *   node scripts/sync-shared.cjs --check  # read-only SHA-256 check (exit 1 on drift)
 */
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

const MIRRORS = {
  'shared/cloudPrinter.js': [
    'cloudfunctions/adminApi/cloudPrinter.js',
    'cloudfunctions/updateOrder/cloudPrinter.js',
  ],
  'shared/detectPages.js': [
    'cloudfunctions/createOrder/detectPages.js',
    'cloudfunctions/parsePdfPreview/detectPages.js',
  ],
  'shared/fileProcessing.js': [
    'cloudfunctions/createOrder/fileProcessing.js',
    'cloudfunctions/parsePdfPreview/fileProcessing.js',
  ],
  'shared/officeConverter.js': [
    'cloudfunctions/parsePdfPreview/officeConverter.js',
  ],
  'shared/orderLifecycle.js': [
    'cloudfunctions/adminApi/orderLifecycle.js',
    'cloudfunctions/updateOrder/orderLifecycle.js',
  ],
  'shared/orderRequest.js': [
    'cloudfunctions/createOrder/orderRequest.js',
  ],
  'shared/orderService.js': [
    'cloudfunctions/adminApi/orderService.js',
    'cloudfunctions/updateOrder/orderService.js',
  ],
  'shared/printPdf.js': [
    'cloudfunctions/createOrder/printPdf.js',
    'cloudfunctions/parsePdfPreview/printPdf.js',
  ],
  'shared/printPdfWorker.js': [
    'cloudfunctions/createOrder/printPdfWorker.js',
    'cloudfunctions/parsePdfPreview/printPdfWorker.js',
  ],
  'shared/quote.js': [
    'admin-web/quote.js',
    'customer-web/quote.js',
    'cloudfunctions/adminApi/quote.js',
    'cloudfunctions/createOrder/quote.js',
    'cloudfunctions/updateOrder/quote.js',
  ],
  'shared/stations.js': [
    'cloudfunctions/adminApi/stations.js',
    'cloudfunctions/createOrder/stations.js',
    'cloudfunctions/getShopStatus/stations.js',
    'cloudfunctions/login/stations.js',
    'cloudfunctions/setAdmin/stations.js',
    'cloudfunctions/updateOrder/stations.js',
  ],
};

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

const checkOnly = process.argv.includes('--check');
let totalTargets = 0;
let updated = 0;
const drifted = [];

for (const [srcRel, targets] of Object.entries(MIRRORS)) {
  const srcAbs = path.join(ROOT, srcRel);
  if (!fs.existsSync(srcAbs)) {
    console.error(`ERROR: missing source ${srcRel}`);
    process.exit(1);
  }
  const srcBuf = fs.readFileSync(srcAbs);
  const srcHash = sha256(srcBuf);

  for (const dstRel of targets) {
    totalTargets++;
    const dstAbs = path.join(ROOT, dstRel);
    const exists = fs.existsSync(dstAbs);
    const dstHash = exists ? sha256(fs.readFileSync(dstAbs)) : '(missing)';
    if (dstHash === srcHash) continue;

    if (checkOnly) {
      drifted.push({ srcRel, dstRel, srcHash: srcHash.slice(0, 12), dstHash: dstHash.slice(0, 12) });
    } else {
      fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
      fs.writeFileSync(dstAbs, srcBuf);
      const afterHash = sha256(fs.readFileSync(dstAbs));
      if (afterHash !== srcHash) {
        console.error(`ERROR: SHA-256 mismatch after copying ${srcRel} -> ${dstRel}`);
        process.exit(1);
      }
      updated++;
      console.log(`SYNC  ${srcRel} -> ${dstRel} (${srcHash.slice(0, 12)})`);
    }
  }
}

if (checkOnly) {
  if (drifted.length) {
    console.error(`FAIL  ${drifted.length}/${totalTargets} shared mirror(s) out of sync:`);
    for (const d of drifted) {
      console.error(`  - ${d.dstRel} (${d.dstHash}) != ${d.srcRel} (${d.srcHash})`);
    }
    console.error('Run `npm run sync:shared` to update.');
    process.exit(1);
  }
  console.log(`OK    All ${totalTargets} shared mirrors match shared/*.js (SHA-256 verified).`);
} else {
  console.log(`OK    Synced ${updated} file(s); all ${totalTargets} shared mirrors verified.`);
}

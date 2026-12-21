#!/usr/bin/env node
/**
 * Read-only CloudBase NoSQL inspector for milo-print-shop.
 * Replaces ad-hoc multi-escaped `tcb db nosql execute | node -e` shell one-liners.
 *
 * Usage:
 *   node scripts/tcb-inspect.cjs --status
 *   node scripts/tcb-inspect.cjs --active-jobs
 *   node scripts/tcb-inspect.cjs --recent-orders [N]
 *   node scripts/tcb-inspect.cjs --check-fp <64-char-sha256>
 *   node scripts/tcb-inspect.cjs --status --active-jobs --json
 */
'use strict';

const { execFileSync } = require('node:child_process');

const DEFAULT_ENV = process.env.TCB_ENV_ID || 'cloud1-xxxxxx';
const ONLINE_WINDOW_MS = 90 * 1000;

function deepParse(x) {
  if (typeof x === 'string') {
    const s = x.trim();
    if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) {
      try {
        return deepParse(JSON.parse(s));
      } catch (_) {
        return x;
      }
    }
    return x;
  }
  if (Array.isArray(x)) return x.map(deepParse);
  if (x && typeof x === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(x)) out[k] = deepParse(v);
    return out;
  }
  return x;
}

function toTimestampMs(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'object') {
    const inner = v.$date ?? v.$numberLong ?? v.$numberDouble ?? v.$numberInt;
    if (inner !== undefined) return toTimestampMs(inner);
    return null;
  }
  if (typeof v === 'number' && Number.isFinite(v)) return v > 1e12 ? v : v * 1000;
  if (typeof v === 'string') {
    const n = Number(v);
    if (Number.isFinite(n) && n > 1e11) return n > 1e12 ? n : n * 1000;
    const parsed = Date.parse(v);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function toNum(v, fallback = 0) {
  if (v === null || v === undefined) return fallback;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'object') {
    const inner = v.$numberInt ?? v.$numberLong ?? v.$numberDouble;
    if (inner !== undefined) return toNum(inner, fallback);
    return fallback;
  }
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function fmtTime(v) {
  const ms = toTimestampMs(v);
  if (ms === null) return String(v ?? '');
  return new Date(ms).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
}

function collectDocs(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectDocs(item, out);
    return out;
  }
  if (typeof node._id === 'string' && !('CommandType' in node)) {
    out.push(node);
    return out;
  }
  for (const val of Object.values(node)) collectDocs(val, out);
  return out;
}

function queryCollection(envId, tableName, commandObj) {
  const payload = [
    {
      TableName: tableName,
      CommandType: 'QUERY',
      Command: JSON.stringify(commandObj),
    },
  ];
  const stdout = execFileSync(
    'tcb',
    ['db', 'nosql', 'execute', '-e', envId, '--json', '--command', JSON.stringify(payload)],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  );
  const parsed = deepParse(stdout);
  return collectDocs(parsed);
}

function parseArgs(argv) {
  const opts = {
    env: DEFAULT_ENV,
    status: false,
    activeJobs: false,
    recentOrders: 0,
    checkFp: '',
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--env') opts.env = argv[++i];
    else if (a === '--status') opts.status = true;
    else if (a === '--active-jobs') opts.activeJobs = true;
    else if (a === '--recent-orders') {
      const next = argv[i + 1];
      if (next && /^\d+$/.test(next)) {
        opts.recentOrders = Number(argv[++i]);
      } else {
        opts.recentOrders = 8;
      }
    } else if (a === '--check-fp') opts.checkFp = String(argv[++i] || '').trim().toLowerCase();
    else if (a === '--json') opts.json = true;
    else if (a === '-h' || a === '--help') {
      console.log(
        [
          'Usage: node scripts/tcb-inspect.cjs [options]',
          '  --env <envId>          CloudBase env ID (default: cloud1-xxxxxx)',
          '  --status               Show stations open/enabled, printer heartbeats & locks',
          '  --active-jobs          Show queued / sent / paused print jobs',
          '  --recent-orders [N]    Show latest N orders (default 8)',
          '  --check-fp <sha256>    Match 64-char fingerprint against bound station hashes (safe)',
          '  --json                 Output structured JSON',
        ].join('\n')
      );
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${a}`);
      process.exit(2);
    }
  }
  if (!opts.status && !opts.activeJobs && !opts.recentOrders && !opts.checkFp) {
    opts.status = true;
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const report = { env: opts.env, checkedAt: fmtTime(Date.now()) };

  if (opts.status || opts.checkFp) {
    const docs = queryCollection(opts.env, 'settings', {
      find: 'settings',
      filter: { _id: { $in: ['printer', 'stations', 'shop', 'printerLock_s1', 'printerLock_s2'] } },
      limit: 10,
    });
    const byId = Object.fromEntries(docs.map(d => [d._id, d]));

    const printerDoc = byId.printer || {};
    const printers = {};
    const now = Date.now();
    for (const [sid, info] of Object.entries(printerDoc.printers || {})) {
      if (!info || typeof info !== 'object') continue;
      const lastMs = toTimestampMs(info.lastSeenAt);
      const ageSec = lastMs !== null ? Math.round((now - lastMs) / 1000) : null;
      printers[sid] = {
        configured: Boolean(info.tokenHash),
        fpPrefix: info.tokenHash ? String(info.tokenHash).slice(0, 12) : '',
        printerName: info.printerName || '',
        online: ageSec !== null && ageSec * 1000 <= ONLINE_WINDOW_MS,
        ageSec,
        lastSeenAt: lastMs !== null ? fmtTime(lastMs) : '',
        version: info.helperVersion || info.version || '',
      };
    }

    if (opts.checkFp) {
      const matches = [];
      for (const [sid, info] of Object.entries(printerDoc.printers || {})) {
        if (info && typeof info.tokenHash === 'string' && info.tokenHash.toLowerCase() === opts.checkFp) {
          matches.push(sid);
        }
      }
      report.fingerprintCheck = {
        inputPrefix: opts.checkFp.slice(0, 12),
        length: opts.checkFp.length,
        validHex64: /^[a-f0-9]{64}$/.test(opts.checkFp),
        matchedStations: matches,
      };
    }

    if (opts.status) {
      const stations = ((byId.stations && (byId.stations.items || byId.stations.stations)) || []).map(s => ({
        id: s.id,
        name: s.name,
        open: s.open !== false,
        enabled: s.enabled !== false,
        managerName: s.managerName || '',
      }));
      const locks = {};
      for (const lid of ['printerLock_s1', 'printerLock_s2']) {
        if (byId[lid]) {
          locks[lid] = {
            orderId: byId[lid].orderId || '',
            holder: byId[lid].holder || byId[lid].stationId || '',
            updatedAt: fmtTime(byId[lid].updatedAt || byId[lid].lockedAt || ''),
          };
        }
      }
      report.shopOpen = byId.shop ? byId.shop.open !== false : true;
      report.stations = stations;
      report.printers = printers;
      report.locks = locks;
    }
  }

  if (opts.activeJobs) {
    const jobs = queryCollection(opts.env, 'orders', {
      find: 'orders',
      filter: { 'printJob.status': { $in: ['queued', 'sent', 'paused'] } },
      sort: { createdAt: -1 },
      limit: 30,
    });
    report.activeJobs = jobs.map(o => ({
      orderId: o._id,
      code: String(o._id || '').slice(-6).toUpperCase(),
      stationId: o.stationId || '',
      orderStatus: o.status || '',
      jobStatus: o.printJob && o.printJob.status,
      files: Array.isArray(o.files) ? o.files.length : 0,
      priority: toNum(o.printJob && o.printJob.priority, 0),
      updatedAt: fmtTime((o.printJob && o.printJob.updatedAt) || o.updatedAt || o.createdAt),
    }));
  }

  if (opts.recentOrders > 0) {
    const orders = queryCollection(opts.env, 'orders', {
      find: 'orders',
      filter: {},
      sort: { createdAt: -1 },
      limit: opts.recentOrders,
    });
    report.recentOrders = orders.map(o => {
      const cents = toNum(o.totalPriceCents, NaN);
      return {
        orderId: o._id,
        code: String(o._id || '').slice(-6).toUpperCase(),
        stationId: o.stationId || '',
        yuan: Number.isFinite(cents) ? (cents / 100).toFixed(2) : '?',
        status: o.status || '',
        jobStatus: (o.printJob && o.printJob.status) || '-',
        files: Array.isArray(o.files) ? o.files.length : 0,
        createdAt: fmtTime(o.createdAt),
      };
    });
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`=== TCB Inspect (${report.env} @ ${report.checkedAt}) ===`);
  if (report.stations) {
    console.log(`\nShop global open: ${report.shopOpen}`);
    console.log('Stations:');
    for (const s of report.stations) {
      const p = report.printers[s.id] || {};
      const state = s.enabled ? (s.open ? '营业中' : '休息中') : '已停用';
      const hb = p.configured
        ? `${p.online ? 'ONLINE' : 'OFFLINE'} (${p.ageSec ?? '?'}s ago) printer="${p.printerName}" fp=${p.fpPrefix}…`
        : '未绑定打印电脑';
      console.log(`  - ${s.id} (${s.name}): [${state}] | ${hb}`);
    }
    const lockKeys = Object.keys(report.locks || {});
    if (lockKeys.length) {
      console.log('Printer locks:');
      for (const k of lockKeys) {
        const lk = report.locks[k];
        console.log(`  - ${k}: orderId=${lk.orderId || '(idle)'} updatedAt=${lk.updatedAt}`);
      }
    }
  }
  if (report.fingerprintCheck) {
    const fc = report.fingerprintCheck;
    console.log(
      `\nFingerprint check: prefix=${fc.inputPrefix}… len=${fc.length} valid64=${fc.validHex64} matched=${JSON.stringify(fc.matchedStations)}`
    );
  }
  if (report.activeJobs) {
    console.log(`\nActive print jobs (${report.activeJobs.length}):`);
    if (!report.activeJobs.length) console.log('  (none — queues idle)');
    for (const j of report.activeJobs) {
      console.log(
        `  - #${j.code} [${j.stationId}] order=${j.orderStatus} job=${j.jobStatus} files=${j.files} pri=${j.priority} @ ${j.updatedAt}`
      );
    }
  }
  if (report.recentOrders) {
    console.log(`\nRecent orders (${report.recentOrders.length}):`);
    for (const o of report.recentOrders) {
      console.log(
        `  - #${o.code} [${o.stationId}] ¥${o.yuan} status=${o.status} job=${o.jobStatus} files=${o.files} @ ${o.createdAt}`
      );
    }
  }
}

try {
  main();
} catch (err) {
  console.error('tcb-inspect error:', err && err.stderr ? String(err.stderr).trim() : (err.message || err));
  process.exit(1);
}

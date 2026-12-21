const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const Office = require('../../shared/officeConverter');
const SAMPLE_PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
const SAMPLE_DOCX = Buffer.from('PK\x03\x04fake-docx-bytes-for-unit-test');

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}
function close(server) {
  return new Promise(resolve => server.close(resolve));
}

async function withEnv(patch, fn) {
  const backup = {};
  for (const k of Object.keys(patch)) backup[k] = process.env[k];
  try {
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(backup)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function main() {
  // 1. Byte-identical sync check
  assert.equal(
    fs.readFileSync(path.join(root, 'shared/officeConverter.js'), 'utf8'),
    fs.readFileSync(path.join(root, 'cloudfunctions/parsePdfPreview/officeConverter.js'), 'utf8'),
    'shared/officeConverter.js must match cloudfunctions/parsePdfPreview/officeConverter.js'
  );
  console.log('PASS 1. shared & parsePdfPreview officeConverter.js byte-identical');

  // 2. COS v5 Authorization signature verification (exact Tencent COS spec)
  const auth = Office.buildCosAuthorization({
    secretId: 'AKIDtest123456',
    secretKey: 'SecretKeyTestABC',
    method: 'GET',
    pathname: '/tmp/sample.docx',
    query: { dstType: 'pdf', 'ci-process': 'doc-preview', srcType: 'docx' },
    host: 'milo-doc-convert-1250000000.cos.ap-shanghai.myqcloud.com',
    nowSec: 1700000100
  });
  assert(auth.includes('q-sign-algorithm=sha1'));
  assert(auth.includes('q-ak=AKIDtest123456'));
  assert(auth.includes('q-sign-time=1700000040;1700000400'));
  assert(auth.includes('q-header-list=host'));
  assert(auth.includes('q-url-param-list=ci-process;dsttype;srctype'), 'query keys must be lowercase sorted');
  const expectedKeyTime = '1700000040;1700000400';
  const expectedSignKey = crypto.createHmac('sha1', 'SecretKeyTestABC').update(expectedKeyTime).digest('hex');
  const expectedHttpString = 'get\n/tmp/sample.docx\nci-process=doc-preview&dsttype=pdf&srctype=docx\nhost=milo-doc-convert-1250000000.cos.ap-shanghai.myqcloud.com\n';
  const expectedStringToSign = 'sha1\n' + expectedKeyTime + '\n' + crypto.createHash('sha1').update(expectedHttpString).digest('hex') + '\n';
  const expectedSig = crypto.createHmac('sha1', expectedSignKey).update(expectedStringToSign).digest('hex');
  assert(auth.endsWith('q-signature=' + expectedSig), 'HMAC-SHA1 signature must match spec');
  console.log('PASS 2. Tencent COS/CI v5 Authorization signature matches specification');

  // 3. Fast sync path (PUT -> GET ci-process=doc-preview&dstType=pdf -> DELETE), never leaks filename
  {
    const events = [];
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const u = new URL(req.url, 'http://127.0.0.1');
        assert(String(req.headers.authorization || '').startsWith('q-sign-algorithm=sha1&q-ak=AKID_SYNC'), 'missing COS auth');
        assert(!req.url.includes('敏感论文'), 'customer filename must never appear in COS path');
        events.push({ method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams) });
        if (req.method === 'PUT') { res.writeHead(200); res.end(); return; }
        if (req.method === 'GET' && u.searchParams.get('ci-process') === 'doc-preview' && u.searchParams.get('dstType') === 'pdf') {
          res.writeHead(200, { 'Content-Type': 'application/pdf' });
          res.end(SAMPLE_PDF);
          return;
        }
        if (req.method === 'DELETE') { res.writeHead(204); res.end(); return; }
        res.writeHead(404); res.end();
      });
    });
    const port = await listen(srv);
    try {
      const pdf = await withEnv({
        MILO_LOCAL_CONVERTER: '1',
        TENCENT_CI_SECRET_ID: 'AKID_SYNC',
        TENCENT_CI_SECRET_KEY: 'KEY_SYNC',
        TENCENT_CI_BUCKET: 'milo-doc-convert-1250000000',
        TENCENT_CI_REGION: 'ap-shanghai',
        TENCENT_CI_ENDPOINT: `http://127.0.0.1:${port}`,
        OFFICE_CONVERTER_URL: undefined,
        OFFICE_CONVERTER_TOKEN: undefined
      }, () => Office.convert(SAMPLE_DOCX, '敏感论文终稿.docx', 15000));
      assert(pdf.equals(SAMPLE_PDF));
      assert.deepEqual(events.map(e => e.method), ['PUT', 'GET', 'DELETE']);
      assert.equal(events[1].query['ci-process'], 'doc-preview');
      assert.equal(events[1].query.dstType, 'pdf');
      assert.equal(events[1].query.srcType, 'docx');
      assert.equal(events[0].path, events[2].path, 'temp source object must be deleted');
      assert(/^\/tmp\/[a-f0-9]{24}\.docx$/.test(events[0].path));
    } finally {
      await close(srv);
    }
  }
  console.log('PASS 3. Fast sync doc-preview -> PDF succeeds, anonymizes key, and cleans up');

  // 4. Async DocProcess fallback when sync returns 503 (PUT -> sync 503 -> /docqueue -> POST /doc_jobs -> poll -> GET pdf -> DELETE both)
  {
    const events = [];
    let pollCount = 0;
    let savedOutObj = '';
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const u = new URL(req.url, 'http://127.0.0.1');
        const body = Buffer.concat(chunks).toString('utf8');
        events.push(`${req.method} ${u.pathname}${u.search}`);
        if (req.method === 'PUT') { res.writeHead(200); res.end(); return; }
        if (req.method === 'GET' && u.searchParams.get('ci-process') === 'doc-preview') {
          res.writeHead(503); res.end('<Error><Code>Timeout</Code></Error>'); return;
        }
        if (req.method === 'GET' && u.pathname === '/docqueue') {
          res.writeHead(200, { 'Content-Type': 'application/xml' });
          res.end('<Response><QueueList><QueueId>p_paused</QueueId><State>Paused</State></QueueList><QueueList><QueueId>p_active_123</QueueId><State>Active</State></QueueList></Response>');
          return;
        }
        if (req.method === 'POST' && u.pathname === '/doc_jobs') {
          assert(body.includes('<QueueId>p_active_123</QueueId>'));
          assert(body.includes('<TgtType>pdf</TgtType>'));
          assert(body.includes('<SrcType>pptx</SrcType>'));
          const m = body.match(/<Output>[\s\S]*?<Object>([^<]+)<\/Object>/);
          assert(m, 'output object missing');
          savedOutObj = '/' + m[1];
          res.writeHead(200, { 'Content-Type': 'application/xml' });
          res.end('<Response><JobsDetail><JobId>j_async_999</JobId><State>Submitted</State></JobsDetail></Response>');
          return;
        }
        if (req.method === 'GET' && u.pathname === '/doc_jobs/j_async_999') {
          pollCount++;
          const st = pollCount >= 2 ? 'Success' : 'Running';
          res.writeHead(200, { 'Content-Type': 'application/xml' });
          res.end(`<Response><JobsDetail><JobId>j_async_999</JobId><State>${st}</State></JobsDetail></Response>`);
          return;
        }
        if (req.method === 'GET' && u.pathname === savedOutObj) {
          res.writeHead(200, { 'Content-Type': 'application/pdf' });
          res.end(SAMPLE_PDF);
          return;
        }
        if (req.method === 'DELETE') { res.writeHead(204); res.end(); return; }
        res.writeHead(404); res.end();
      });
    });
    const port = await listen(srv);
    try {
      const pdf = await withEnv({
        MILO_LOCAL_CONVERTER: '1',
        TENCENT_CI_SECRET_ID: 'AKID_ASYNC',
        TENCENT_CI_SECRET_KEY: 'KEY_ASYNC',
        TENCENT_CI_BUCKET: 'milo-doc-convert-1250000000',
        TENCENT_CI_REGION: 'ap-shanghai',
        TENCENT_CI_ENDPOINT: `http://127.0.0.1:${port}`,
        OFFICE_CONVERTER_URL: undefined,
        OFFICE_CONVERTER_TOKEN: undefined
      }, () => Office.convert(SAMPLE_DOCX, 'complex-slides.pptx', 20000));
      assert(pdf.equals(SAMPLE_PDF));
      assert.equal(pollCount, 2);
      const deletes = events.filter(e => e.startsWith('DELETE '));
      assert.equal(deletes.length, 2, 'must clean up both source and output PDF objects');
      assert(deletes.some(e => e === 'DELETE ' + savedOutObj));
    } finally {
      await close(srv);
    }
  }
  console.log('PASS 4. Large/complex doc auto-upgrades to async DocProcess job and cleans up both objects');

  // 5. Fallback to self-hosted converter when Tencent CI fails (e.g. 403)
  {
    let ciDeletes = 0;
    let fallbackHits = 0;
    const ciSrv = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (req.method === 'PUT') { res.writeHead(200); res.end(); return; }
        if (req.method === 'DELETE') { ciDeletes++; res.writeHead(204); res.end(); return; }
        res.writeHead(403); res.end('<Error><Code>AccessDenied</Code></Error>');
      });
    });
    const fallbackSrv = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        fallbackHits++;
        assert.equal(req.headers['x-file-extension'], 'docx');
        res.writeHead(200, { 'Content-Type': 'application/pdf' });
        res.end(SAMPLE_PDF);
      });
    });
    const [ciPort, fbPort] = await Promise.all([listen(ciSrv), listen(fallbackSrv)]);
    try {
      const pdf = await withEnv({
        MILO_LOCAL_CONVERTER: '1',
        TENCENT_CI_SECRET_ID: 'AKID_FB',
        TENCENT_CI_SECRET_KEY: 'KEY_FB',
        TENCENT_CI_BUCKET: 'milo-doc-convert-1250000000',
        TENCENT_CI_REGION: 'ap-shanghai',
        TENCENT_CI_ENDPOINT: `http://127.0.0.1:${ciPort}`,
        OFFICE_CONVERTER_URL: `http://127.0.0.1:${fbPort}/convert`,
        OFFICE_CONVERTER_TOKEN: 'a'.repeat(32)
      }, () => Office.convert(SAMPLE_DOCX, 'fallback.docx', 25000));
      assert(pdf.equals(SAMPLE_PDF));
      assert.equal(fallbackHits, 1, 'must fall back to self-hosted converter');
      assert.equal(ciDeletes, 1, 'must still delete temp object on CI failure');
    } finally {
      await Promise.all([close(ciSrv), close(fallbackSrv)]);
    }
  }
  console.log('PASS 5. Tencent CI failure automatically falls back to self-hosted converter and cleans up');

  console.log('TencentCI: 5 passed, 0 failed');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});

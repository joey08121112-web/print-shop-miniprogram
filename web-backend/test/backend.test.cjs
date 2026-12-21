const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { PDFDocument } = require('pdf-lib');
const { createApp, passwordHash } = require('../server.cjs');
const Core = require('../../customer-web/core');
const Quote = require('../../shared/quote');
const origin = 'https://milo-test.example';
const adminHash = passwordHash('test-only-password');
async function fixture(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'milo-backend-'));
  const app = createApp({ dataDir: dir, origin, adminHash, ...extra });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const client = () => {
    let cookie = '', csrf = '';
    async function request(url, body, options = {}) {
      const response = await fetch(base + url, { ...(body !== undefined ? {method:'POST',body:body instanceof FormData ? body : JSON.stringify(body)} : {}),...options,
        headers:{Cookie:cookie,Origin:origin,...(body instanceof FormData ? {} : {'Content-Type':'application/json'}),'X-CSRF-Token':csrf,...options.headers} });
      if(response.headers.get('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
      const type = response.headers.get('content-type') || '';
      const data = type.includes('application/json') ? await response.json() : await response.arrayBuffer();
      if(data.csrfToken) csrf=data.csrfToken;
      return {status:response.status,data,headers:response.headers};
    }
    return {request,init:()=>request('/api/session')};
  };
  return {app,dir,client,base,close:async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));app.locals.close();fs.rmSync(dir,{recursive:true,force:true});Quote.configurePricing(Quote.defaultPricing());}};
}
async function sample() { const pdf = await PDFDocument.create();for(let i=0;i<5;i++)pdf.addPage();return Buffer.from(await pdf.save()); }
async function upload(client, bytes, name='五页.pdf') { const body=new FormData();body.set('file',new Blob([bytes]),name);return client.request('/api/uploads',body); }
const body = u => ({ files:[{id:'file-1',uploadId:u.uploadId,name:'forged.pdf',pages:1,priceCents:1,copies:1,color:false,doubleSided:true,printRange:''}],
  pickupMode:'pickup',customerName:'测试顾客',phone:'13800000000',address:'',remark:'仅合成测试',pickupAt:Core.slots()[0],pickupTimezone:'Asia/Shanghai' });
const action = (order, name, data={})=>({action:name,data:{operationId:crypto.randomUUID(),expectedRevision:order.revision,expectedQuoteVersion:order.quoteVersion,...data}});

test('真实 PDF、报价、建单幂等、会话隔离、收款门禁及持久化', async t=>{
  const f=await fixture();t.after(f.close);
  const a=f.client(),b=f.client(),admin=f.client();
  const session=await a.init();await b.init();await admin.init();
  assert.match(session.headers.get('set-cookie'),/HttpOnly/);assert.match(session.headers.get('set-cookie'),/Secure/);assert.match(session.headers.get('set-cookie'),/SameSite=Strict/);
  assert.equal((await a.request('/api/admin/orders')).status,401);
  assert.equal((await a.request('/api/quotes',{}, {headers:{Origin:'https://attacker.example','X-CSRF-Token':session.data.csrfToken}})).status,403);
  assert.equal((await upload(a,Buffer.from('not a PDF'))).status,422);
  const uploaded=await upload(a,await sample());assert.equal(uploaded.status,200);assert.equal(uploaded.data.pages,5);
  const u=uploaded.data,details=body(u);
  assert.equal((await b.request(u.previewUrl)).status,404);
  assert.equal((await b.request('/api/quotes',details)).status,404);
  const q=await a.request('/api/quotes',details);assert.equal(q.status,200);assert.equal(q.data.totalPriceCents,105);
  const createBody={...details,quoteId:q.data.quoteId,requestId:crypto.randomUUID()};
  const first=await a.request('/api/orders',createBody);assert.equal(first.status,200,JSON.stringify(first.data));
  let order=first.data.order;assert.equal(order.files[0].pages,5);assert.equal(order.files[0].name,'五页.pdf');assert.equal(order.files[0].contentSha256.length,64);assert.equal(order.totalPriceCents,105);assert.equal(order.quoteApprovedBy,'auto');
  const replay=await a.request('/api/orders',createBody);assert.equal(replay.data.order.id,order.id);assert.equal(f.app.locals.db.prepare('SELECT COUNT(*) n FROM orders').get().n,1);
  assert.equal((await a.request('/api/orders',{...createBody,remark:'changed'})).status,409);
  assert.equal((await b.request('/api/orders')).data.orders.length,0);
  assert.equal((await b.request('/api/orders/'+order.id+'/actions',action(order,'userCancelOrder',{reason:'forged'}))).status,404);
  const absent=crypto.randomUUID();assert.equal((await a.request('/api/orders/by-request/'+absent)).data.state,'not_found');
  assert.equal((await a.request('/api/orders',{...createBody,requestId:absent})).status,409);
  const oldSession=await admin.init();assert.equal((await admin.request('/api/admin/login',{username:'owner',password:'bad'})).status,401);
  const login=await admin.request('/api/admin/login',{username:'owner',password:'test-only-password'});assert.equal(login.status,200);assert.notEqual(login.data.csrfToken,oldSession.data.csrfToken);
  assert.equal((await admin.request(u.previewUrl)).status,200);
  assert.equal((await admin.request('/api/admin/orders/'+order.id+'/actions',action(order,'advanceStatus',{nextStatus:'processing'}))).status,409);
  const confirm=action(order,'confirmReceipt',{amountCents:105,quoteVersion:order.quoteVersion,receiptKey:crypto.randomUUID(),receivedAt:new Date().toISOString(),note:'合成测试，未发生真实收款'});
  let r=await admin.request('/api/admin/orders/'+order.id+'/actions',confirm);assert.equal(r.status,200,JSON.stringify(r.data));order=r.data.order;assert.equal(order.capabilities.canAdvance,true);
  r=await admin.request('/api/admin/orders/'+order.id+'/actions',confirm);assert.equal(r.data.order.receipts.length,1);
  assert.equal((await admin.request('/api/admin/orders/'+order.id+'/actions',action(first.data.order,'advanceStatus',{nextStatus:'processing'}))).status,409);
  for(const nextStatus of ['processing','ready','delivered']){r=await admin.request('/api/admin/orders/'+order.id+'/actions',action(order,'advanceStatus',{nextStatus}));assert.equal(r.status,200);order=r.data.order;assert.equal(order.status,nextStatus);}
  // A second process opens the same durable DB. Container replacement must not lose orders.
  const other=createApp({dataDir:f.dir,origin,adminHash});assert.equal(other.locals.db.prepare('SELECT COUNT(*) n FROM orders').get().n,1);other.locals.close();
  // Expiry removes both byte copies, while the order and monetary snapshots remain.
  f.app.locals.db.prepare('UPDATE uploads SET expires=0 WHERE id=?').run(u.uploadId);await f.app.locals.cleanup();
  assert.equal((await a.request(u.previewUrl)).status,410);assert.equal((await admin.request(u.previewUrl)).status,410);
  assert.equal(fs.readdirSync(path.join(f.dir,'files')).length,0);assert.equal((await a.request('/api/orders')).data.orders[0].totalPriceCents,105);
  const orphan=path.join(f.dir,'files',crypto.randomUUID()+'.original');fs.writeFileSync(orphan,'synthetic crash residue');fs.utimesSync(orphan,1,1);await f.app.locals.cleanup();assert.equal(fs.existsSync(orphan),false);
  for(const p of ['/admin-preview.html','/admin-preview.js','/server.cjs','/data/orders.sqlite','/.env','/README.md'])assert.equal((await a.request(p)).status,404,p);
  for(const p of ['/','/admin','/admin.js','/admin.css','/config.js'])assert.equal((await a.request(p)).status,200,p);
});

test('内容指纹、报价变更及自助取消规则',async t=>{
  const f=await fixture();t.after(f.close);const a=f.client(),admin=f.client();await a.init();await admin.init();await admin.request('/api/admin/login',{username:'owner',password:'test-only-password'});
  const u=(await upload(a,await sample())).data,details=body(u);
  const q=(await a.request('/api/quotes',details)).data;
  let s=(await admin.request('/api/admin/settings')).data;
  s={...s,pricing:{...s.pricing,blackSingle:30,blackDouble:50,deliveryFee:200,freeDeliveryFrom:2000}};
  assert.equal((await admin.request('/api/admin/settings',s)).status,200);
  assert.equal((await a.request('/api/orders',{...details,quoteId:q.quoteId,requestId:crypto.randomUUID()})).status,409);
  const updated=await a.request('/api/quotes',{...details,pickupMode:'delivery',address:'测试地址'});assert.equal(updated.data.totalPriceCents,330);
  const q2=(await a.request('/api/quotes',details)).data;assert.equal(q2.totalPriceCents,130);
  const c=await a.request('/api/orders',{...details,quoteId:q2.quoteId,requestId:crypto.randomUUID()});assert.equal(c.status,200);
  const cancelled=await a.request('/api/orders/'+c.data.order.id+'/actions',action(c.data.order,'userCancelOrder',{reason:'仅测试取消'}));assert.equal(cancelled.status,200);assert.equal(cancelled.data.order.status,'cancelled');
  fs.appendFileSync(path.join(f.dir,'files',u.uploadId+'.pdf'),'tampered');
  assert.equal((await a.request('/api/quotes',details)).status,409);
});

test('单实例转换限流，未关联文件禁止后台访问',async t=>{
  let release,started;const ready=new Promise(r=>started=r),wait=new Promise(r=>release=r);
  const f=await fixture({prepare:async bytes=>{started();await wait;return {pdf:bytes,pages:1,sha256:crypto.createHash('sha256').update(bytes).digest('hex')};}});t.after(f.close);
  const a=f.client(),b=f.client();await a.init();await b.init();
  const uploading=upload(a,Buffer.from('synthetic'));await ready;
  assert.equal((await upload(b,Buffer.from('synthetic'))).status,429);release();assert.equal((await uploading).status,200);
  const admin=f.client();await admin.init();await admin.request('/api/admin/login',{username:'owner',password:'test-only-password'});
  const u=f.app.locals.db.prepare('SELECT id FROM uploads').get();assert.equal((await admin.request('/api/files/'+u.id+'/pdf')).status,403);
});

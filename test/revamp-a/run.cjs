const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),{createRequire}=require('node:module');
const Q=require('../../shared/quote');const Detect=require('../../shared/detectPages');
const {PDFDocument}=require('pdf-lib'),JSZip=require('jszip');
// Load actual parser dependencies before the historical harness installs its synthetic PDF stub.
require('../../cloudfunctions/createOrder/detectPages');require('../../cloudfunctions/parsePdfPreview/detectPages');
const h=require('../parallel-a/harness.cjs');
const tests=[];const test=(name,fn)=>tests.push([name,fn]);
const root=path.resolve(__dirname,'../..');
async function office(kind,pages){const z=new JSZip();z.file('[Content_Types].xml',kind==='pptx'?'presentationml':'wordprocessingml');if(pages!==null)z.file('docProps/app.xml',kind==='pptx'?`<Slides>${pages}</Slides>`:`<Pages>${pages}</Pages>`);return z.generateAsync({type:'nodebuffer'});}
async function pdf(n){const d=await PDFDocument.create();for(let i=0;i<n;i++)d.addPage();return Buffer.from(await d.save());}
function summary(pages,copies=1,extra={}){return Q.summarizeFile({pages,copies,color:false,doubleSided:true,...extra});}
function timedHandler(name,detect){const filename=path.join(root,'cloudfunctions',name,'index.js'),req=createRequire(filename);const module={exports:{}};
 vm.runInNewContext(fs.readFileSync(filename,'utf8'),{module,exports:module.exports,require:n=>{if(n==='./printPdf'&&detect){const real=req(n);const fake=async(bytes,ms)=>{const r=await detect.detectPages(bytes,ms);if(!r.pages)throw Error('PDF 处理失败，请重试');return {...r,pdf:bytes,version:1,sha256:require('crypto').createHash('sha256').update(bytes).digest('hex')}};return {...real,prepare:fake,inspect:fake};}if(n==='./fileProcessing'){const m={exports:{}};vm.runInNewContext(fs.readFileSync(path.join(root,'shared/fileProcessing.js'),'utf8'),{module:m,exports:m.exports,setTimeout:(fn,ms)=>setTimeout(fn,Math.min(ms,15)),clearTimeout});return m.exports;}return req(n);},process,Buffer,console,Date,setTimeout:(fn,ms)=>setTimeout(fn,Math.min(ms,15)),clearTimeout},{filename});return module.exports;}
const bounded=p=>Promise.race([p,new Promise(resolve=>setTimeout(()=>resolve({guardExpired:true}),80))]);
test('P01-P08 summary page/sheet/copy/range and integer-cent boundaries',()=>{
 for(const [n,c,s,price]of [[1,1,1,30],[2,1,1,30],[21,1,11,330],[21,2,22,660]]){const r=summary(n,c);assert.equal(r.totalSheets,s);assert.equal(r.priceCents,price);}
 assert.equal(summary(21,1,{doubleSided:false}).priceCents,630);assert.equal(summary(21,1,{color:true}).priceCents,440);
 assert.equal([summary(1),summary(1)].reduce((n,r)=>n+r.totalSheets,0),2);assert.equal([summary(21),summary(21)].reduce((n,r)=>n+r.priceCents,0),660);
 const r=summary(21,1,{printRange:'1-3,3,5'});assert.equal(r.selectedPages,4);assert.equal(r.totalSheets,2);assert.equal(r.priceCents,60);
 for(const range of ['1-25','3-1','1,,2','a'])assert.throws(()=>summary(21,1,{printRange:range}));
 for(const copies of [1.1,0,1000,'1e2'])assert.throws(()=>summary(21,copies));assert.equal(summary(21,1,{printRange:' '}).selectedPages,21);
 const unknown=summary(null,2,{printRange:'1-3'});for(const key of ['totalPages','selectedPages','sheetsPerCopy','totalSheets','priceCents'])assert.equal(unknown[key],null,key);
 assert.equal(summary(21).pageCountSource,'unknown');assert.equal(summary(21).pageCountVerified,false);
 assert.equal(summary(21,1,{pageCountSource:'metadata',pageCountVerified:true}).pageCountVerified,false);
});
test('P09 delivery threshold is printing subtotal and pickup is free',()=>{
 for(const [pages,mode,total]of [[39,'delivery',1170],[40,'delivery',1200],[39,'pickup',1170]]){const q=Q.autoApprove({status:'pending',files:[{id:'f',pages,copies:1,color:false,doubleSided:false}],pickupMode:mode},new Date());assert.equal(q.totalPriceCents,total);}
});
test('P10/P12 actual PDF/Office/signatures evidence; no extension inference',async()=>{
 for(const [bytes,source,verified]of [[await pdf(2),'content',true],[await office('docx',7),'metadata',false],[await office('pptx',12),'metadata',false],[Buffer.from([255,216,255,224,0,0,0,0]),'content',true],[await office('docx',null),'unknown',false],[Buffer.from('broken'),'unknown',false]]){const r=await Detect.detectPages(bytes,8000);assert.equal(r.pageCountSource,source);assert.equal(r.pageCountVerified,verified);}
});
test('P11 real preview/create ignore forged count/price/evidence/role/status, preserve metadata',async()=>{
 h.reset();const b=h.createPayload();Object.assign(b.files[0],{name:'renamed.pdf',pages:999,priceCents:1,pageCountSource:'content',pageCountVerified:true});Object.assign(b,{totalPriceCents:1,status:'delivered',role:'admin'});
 const p=await h.handler('parsePdfPreview').main({uploadId:'upload1',pageCountSource:'content',pageCountVerified:true});assert.equal(p.pageCountSource,'content');assert.equal(p.pageCountVerified,true);
 const r=await h.handler('createOrder').main(b);assert.equal(r.code,0,r.message);assert.equal(r.totalPriceCents,90);assert.equal(r.files[0].pageCountSource,'content');
 const f=h.state.collections.orders[0].files[0];assert.equal(f.pages,3);assert.equal(f.pageCountVerified,true);assert.equal(f.isEstimated,false);assert.equal(h.state.collections.orders[0].status,'pending');
});
test('P10/P11 PDF renamed Office still content and fixed snapshot evidence',async()=>{
 h.reset();const b=h.createPayload(),row=h.state.collections.fileUploads[0];h.state.files.set(row.fileID,await pdf(21));row.printPdfVersion=0;b.files[0].pages=21;b.files[0].doubleSided=true;
 const p=await h.handler('parsePdfPreview').main({uploadId:row._id});assert.equal(p.pageCountSource,'content');assert.equal(p.pages,21);b.files[0].printPdfSha256=p.printPdfSha256;
 const r=await h.handler('createOrder').main(b);assert.equal(r.code,0,r.message);assert.equal(r.totalPriceCents,330);assert.equal(h.state.collections.orders[0].files[0].pageCountVerified,true);
});
test('preview parser internal exception becomes actionable hint without raw internals',async()=>{
 h.reset();h.createPayload();h.state.collections.fileUploads[0].printPdfVersion=0;const preview=timedHandler('parsePdfPreview',{detectPages:async()=>({kind:'pdf',pages:null,error:'INTERNAL_SECRET_OBJECT_PATH'})});
 const r=await preview.main({uploadId:'upload1'});assert.notEqual(r.code,0);assert(!JSON.stringify(r).includes('INTERNAL_SECRET_OBJECT_PATH'));assert.match(r.message,/PDF|重新|核对/);
});
test('preview total deadline bounds hanging download',async()=>{
 h.reset();h.createPayload();h.state.collections.fileUploads[0].printPdfVersion=0;h.state.downloadHook=()=>new Promise(()=>{});
 const r=await bounded(timedHandler('parsePdfPreview').main({uploadId:'upload1'}));assert(!r.guardExpired,'download had no deadline');assert.notEqual(r.code,0);assert.match(r.message,/超时/);assert.equal(r.pageCountSource,'unknown');
});
test('preview success with 3s parser also fits create per-file budget',async()=>{
 h.reset();const b=h.createPayload();h.state.collections.fileUploads[0].printPdfVersion=0;const budgets=[];const detector={detectPages:async(_,ms)=>{budgets.push(ms);return ms<3000?{kind:'unknown',pages:null,timedOut:true}:{kind:'docx',pages:3,pageCountSource:'metadata',pageCountVerified:false};}};
 const prepared=await timedHandler('parsePdfPreview',detector).main({uploadId:'upload1'});assert.equal(prepared.pages,3);b.files[0].printPdfSha256=prepared.printPdfSha256;
 const r=await timedHandler('createOrder',detector).main(b);assert.equal(r.code,0,r.message);assert(budgets.every(ms=>ms>=3000&&ms<=8000),String(budgets));
});
test('create hanging read fails safely and preserves stable request identity for retry',async()=>{
 h.reset();const b=h.createPayload();h.state.downloadHook=()=>new Promise(()=>{});
 const r=await bounded(timedHandler('createOrder').main(b));assert(!r.guardExpired,'create read had no deadline');assert.equal(r.state,'failed');assert.equal(h.state.collections.orders.length,0);assert.equal(h.state.collections.orderRequests[0].state,'failed');assert.equal(h.state.collections.fileUploads[0].state,'uploaded');
});
test('partial file failure creates no partial order; same ID retry and changed payload guard',async()=>{
 h.reset();const b=h.createPayload();const row=h.state.collections.fileUploads[0],other={...row,_id:'upload2',printPdfPath:'print-files/prepared/synthetic/upload2.pdf',printPdfFileID:row.printPdfFileID.replace('upload1.pdf','upload2.pdf'),cloudPath:row.cloudPath.replace('synthetic','other'),fileID:row.fileID.replace('synthetic.docx','other.docx')};h.state.collections.fileUploads.push(other);h.state.files.set(other.fileID,Buffer.from('broken'));h.state.files.set(other.printPdfFileID,Buffer.from('broken'));b.files.push({...b.files[0],uploadId:'upload2',id:'f2'});
 assert.equal((await h.handler('createOrder').main(b)).state,'failed');assert.equal(h.state.collections.orders.length,0);assert(h.state.collections.fileUploads.every(r=>r.state==='uploaded'));
 h.state.files.set(other.printPdfFileID,h.state.files.get(row.printPdfFileID));assert.equal((await h.handler('createOrder').main(b)).code,0);assert.equal((await h.handler('createOrder').main({...b,remark:'changed'})).error,'REQUEST_CONFLICT');assert.equal(h.state.collections.orders.length,1);
});
test('legacy page evidence stays unknown and manual quote cannot promote it',async()=>{
 const f={id:'f',name:'legacy.pdf',pages:21,detectedPages:21,copies:1,doubleSided:true};assert.equal(Q.summarizeFile(f).pageCountSource,'unknown');
 const q=Q.approve({status:'pending',files:[f],pickupMode:'pickup'},{reviewed:true,expectedQuoteVersion:0,files:[{...f,pageCountSource:'content',pageCountVerified:true}]},'boss',new Date());assert.equal(Q.summarizeFile(q.files[0]).pageCountVerified,false);
});
test('manual Office count correction cannot claim the corrected value came from metadata',()=>{
 const file={id:'f',name:'office.docx',pages:3,detectedPages:null,copies:1,pageCountSource:'metadata',pageCountVerified:false};
 const order={status:'pending',pickupMode:'pickup',files:[file]};
 const changed=Q.approve(order,{reviewed:true,expectedQuoteVersion:0,files:[{id:'f',pages:4}]},'boss',new Date());assert.equal(changed.files[0].pages,4);assert.equal(Q.summarizeFile(changed.files[0]).pageCountSource,'unknown');assert.equal(changed.files[0].pageCountVerified,false);
 const unchanged=Q.approve(order,{reviewed:true,expectedQuoteVersion:0,files:[{id:'f',pages:3}]},'boss',new Date());assert.equal(Q.summarizeFile(unchanged.files[0]).pageCountSource,'metadata');
});
test('P17-P20/P28 actual mini and web handlers keep report, receipt, fulfillment separate',async()=>{
 for(const route of ['mini','web']){h.reset();const o=h.seed();h.state.openid='customer';assert.equal((await h.call('mini','reportTransfer',{amountCents:75,quoteVersion:1})).code,0);assert.equal((await h.call('mini','recordReceipt',{})).error,'FORBIDDEN');h.state.openid='boss';assert.equal((await h.call(route,'advanceStatus',{nextStatus:'processing'})).code,-1);
 const r=await h.call(route,'recordReceipt',{amountCents:75,quoteVersion:1,receiptKey:'receipt_v2_'+route,receivedAt:new Date(Date.now()-1000).toISOString(),reportId:o.transferReports[0].id,note:'synthetic verified fact'});assert.equal(r.code,0);assert.equal(r.order.capabilities.canAdvance,false);assert.equal(o.receipts.length,1);
 assert.equal((await h.call(route,'confirmFulfillment',{note:'synthetic reconciliation'})).code,0);assert.equal((await h.call(route,'advanceStatus',{nextStatus:'processing'})).code,0);
 assert.equal((await h.call(route,'advanceStatus',{nextStatus:'ready'})).code,0);assert.equal((await h.call(route,'advanceStatus',{nextStatus:'delivered'})).code,0);}
});
test('P40 trusted ledger -> final PDF auto quote -> receipt -> fulfillment -> delivered',async()=>{
 h.reset();const b=h.createPayload(),row=h.state.collections.fileUploads[0];
 h.state.files.set(row.fileID,await pdf(21));row.printPdfVersion=0;
 const preview=await h.handler('parsePdfPreview').main({uploadId:row._id});assert.equal(preview.pageCountSource,'content');
 Object.assign(b.files[0],{pages:preview.pages,copies:2,doubleSided:true,printPdfSha256:preview.printPdfSha256});
 const made=await h.handler('createOrder').main(b);assert.equal(made.code,0,made.message);assert.equal(made.totalPriceCents,660);const id=made.orderId,o=h.state.collections.orders[0];
 assert.equal((await h.call('mini','reportTransfer',{amountCents:660,quoteVersion:1},id)).code,0);h.state.openid='boss';
 assert.equal((await h.call('web','recordReceipt',{amountCents:660,quoteVersion:1,receiptKey:'chain_receipt_v2',receivedAt:new Date(Date.now()-1000).toISOString(),reportId:o.transferReports[0].id,note:'synthetic actual fact'},id)).code,0);
 const latest=await h.handler('updateOrder').main({action:'getOrder',orderId:id});assert.equal(latest.order.capabilities.canAdvance,true,'免支付版 offline 单免收款即可推进打印；非 offline 单的开印闸门由 parallel-a C02/C04 覆盖');assert.equal(Q.summarizeFile(latest.order.files[0]).totalSheets,22);
 assert.equal((await h.call('web','confirmFulfillment',{note:'synthetic full receipt and current specs'},id)).code,0);
 for(const nextStatus of ['processing','ready','delivered'])assert.equal((await h.call('web','advanceStatus',{nextStatus},id)).code,0);assert.equal(o.status,'delivered');
});
test('P41 auto order direct cancel / report cancel withdraw reapply / late receipt refund replay',async()=>{
 h.reset();let b=h.createPayload(),r=await h.handler('createOrder').main(b);const id=r.orderId;
 assert.equal((await h.call('mini','requestCancellation',{reason:'synthetic untouched cancel'},id)).order.status,'cancelled');
 // 协商取消+迟到账+退款回放是旧收款流的资金链路，用 75 分自洽夹具订单验证（免支付版真实建单为 offline 单，不走资金链）。
 h.reset();const orderId='order1',o=h.seed();h.state.openid='customer';
 assert.equal((await h.call('mini','reportTransfer',{amountCents:75,quoteVersion:1},orderId)).code,0);
 assert.equal((await h.call('mini','requestCancellation',{reason:'synthetic pending money'},orderId)).order.cancellation.status,'pending');
 assert.equal((await h.call('mini','withdrawCancellation',{cancellationId:o.cancellation.id},orderId)).code,0);
 assert.equal((await h.call('mini','requestCancellation',{reason:'synthetic reapply'},orderId)).code,0);h.state.openid='boss';
 assert.equal((await h.call('web','recordReceipt',{amountCents:75,quoteVersion:1,receiptKey:'late_receipt_v2',receivedAt:new Date(Date.now()-1000).toISOString(),reportId:o.transferReports[0].id,note:'synthetic late arrival'},orderId)).code,0);
 assert.equal((await h.call('web','approveCancellation',{cancellationId:o.cancellation.id,retainedCents:0,note:'synthetic agreed cancellation'},orderId)).code,0);
 const task=o.refundTasks.find(t=>t.status==='pending'),payload={operationId:'stable_refund_v2_001',expectedRevision:o.revision,expectedQuoteVersion:o.quoteVersion,taskId:task.id,amountCents:75,refundedAt:new Date(Date.now()-1000).toISOString(),note:'synthetic manual refund already done'};
 assert.equal((await h.call('web','completeRefundTask',payload,orderId)).code,0);assert.equal((await h.call('web','completeRefundTask',payload,orderId)).replayed,true);assert.equal(o.refundTasks.filter(t=>t.status==='completed').length,1);
});
test('preview succeeds but create range invalid against server count; retry result stays failed',async()=>{
 h.reset();const b=h.createPayload();assert.equal((await h.handler('parsePdfPreview').main({uploadId:'upload1'})).pages,3);b.files[0].pages=99;b.files[0].printRange='1-5';
 const r=await h.handler('createOrder').main(b);assert.equal(r.state,'failed');assert.match(r.message,/范围/);assert.equal(h.state.collections.orders.length,0);assert.equal((await h.handler('createOrder').main({action:'getRequestResult',requestId:b.requestId})).state,'failed');
});
test('request normalization equivalent digit strings/range whitespace and ignored claims; effective change conflicts',()=>{
 const R=require('../../shared/orderRequest'),b={requestId:'normalization_001',files:[{uploadId:'u',pages:21,copies:2,color:false,doubleSided:true,printRange:'1-3,3,5'}],pickupMode:'delivery',address:' A ',phone:' 123 ',pickupAt:'2026-10-24T10:00:00+08:00',pickupTimezone:'Asia/Shanghai'};
 const equivalent={...b,address:'A',phone:'123',priceCents:1,role:'admin',files:[{...b.files[0],pages:'21',copies:' 2 ',printRange:'1-3, 5',pageCountVerified:true}]};assert.equal(R.normalize(b).digest,R.normalize(equivalent).digest);
 assert.notEqual(R.normalize(b).digest,R.normalize({...b,files:[{...b.files[0],copies:3}]}).digest);assert.throws(()=>R.normalize({...b,files:[{...b.files[0],doubleSided:'true'}]}));
 const partialA={...b,files:[{...b.files[0],colorPages:'2, 2, 3'}]},partialB={...b,files:[{...b.files[0],colorPages:'2-3'}]};
 assert.equal(R.normalize(partialA).digest,R.normalize(partialB).digest);
 assert.notEqual(R.normalize(b).digest,R.normalize(partialA).digest);
 assert.notEqual(R.normalize(partialA).digest,R.normalize({...b,files:[{...b.files[0],colorPages:'2'}]}).digest);
 const fullColorIgnore={...b,files:[{...b.files[0],color:true,colorPages:'1'}]};
 assert.equal(R.normalize(fullColorIgnore).digest,R.normalize({...b,files:[{...b.files[0],color:true}]}).digest);
});
test('cloud createOrder supports partial colorPages pricing and rejects out-of-range colorPages',async()=>{
 h.reset();const b=h.createPayload();
 b.files[0].doubleSided=true;b.files[0].color=false;b.files[0].colorPages='2';
 const okRes=await h.handler('createOrder').main(b);
 assert.equal(okRes.code,0,okRes.message);
 assert.equal(okRes.totalPriceCents,65);
 const saved=h.state.collections.orders[0];
 assert.equal(saved.files[0].colorPages,'2');
 assert.equal(saved.totalPriceCents,65);

 h.reset();const badReq=h.createPayload();
 badReq.files[0].pages=99;badReq.files[0].color=false;badReq.files[0].colorPages='5';
 const badRes=await h.handler('createOrder').main(badReq);
 assert.equal(badRes.state,'failed');
 assert.match(badRes.message,/彩色页码/);
 assert.equal(h.state.collections.orders.length,0);

 h.reset();const earlyBadReq=h.createPayload();
 earlyBadReq.files[0].pages=3;earlyBadReq.files[0].color=false;earlyBadReq.files[0].colorPages='5';
 const earlyBadRes=await h.handler('createOrder').main(earlyBadReq);
 assert.equal(earlyBadRes.state,'failed');
 assert.equal(earlyBadRes.error,'INVALID_ARGUMENT');
 assert.equal(earlyBadRes.retryable,false);
 assert.match(earlyBadRes.message,/彩色页码/);
 assert.equal(h.state.collections.orders.length,0);
});
test('cloud createOrder prices partial singleSidedPages and rejects invalid/out-of-range singleSidedPages; request digest covers it',async()=>{
 h.reset();const b=h.createPayload();
 b.files[0].doubleSided=true;b.files[0].color=false;b.files[0].singleSidedPages='1,3';
 const okRes=await h.handler('createOrder').main(b);
 assert.equal(okRes.code,0,okRes.message);
 assert.equal(okRes.totalPriceCents,90);
 const saved=h.state.collections.orders[0];
 assert.equal(saved.files[0].singleSidedPages,'1,3');
 assert.equal(saved.files[0].doubleSided,true);
 assert.equal(saved.totalPriceCents,90);

 h.reset();const badReq=h.createPayload();
 badReq.files[0].doubleSided=true;badReq.files[0].singleSidedPages='3-2';
 const badRes=await h.handler('createOrder').main(badReq);
 assert.equal(badRes.state,'failed');
 assert.match(badRes.message,/单面页码/);
 assert.equal(h.state.collections.orders.length,0);

 h.reset();const earlyBadReq=h.createPayload();
 earlyBadReq.files[0].pages=3;earlyBadReq.files[0].doubleSided=true;earlyBadReq.files[0].singleSidedPages='9';
 const earlyBadRes=await h.handler('createOrder').main(earlyBadReq);
 assert.equal(earlyBadRes.state,'failed');
 assert.equal(earlyBadRes.error,'INVALID_ARGUMENT');
 assert.match(earlyBadRes.message,/单面页码/);
 assert.equal(h.state.collections.orders.length,0);

 // 旧请求（不带 singleSidedPages）的请求指纹不变（正文里根本不出现这个字段）；全部单面时忽略单面页码；部分单面写法等价时指纹相同，页码变了指纹才变
 const R=require('../../shared/orderRequest');
 const base={requestId:'side_normalization_001',files:[{uploadId:'u',pages:21,copies:1,color:false,doubleSided:true,printRange:''}],pickupMode:'delivery',address:'A',phone:'123',pickupAt:'2026-10-24T10:00:00+08:00',pickupTimezone:'Asia/Shanghai'};
 const sideA={...base,files:[{...base.files[0],singleSidedPages:'2, 2, 3'}]},sideB={...base,files:[{...base.files[0],singleSidedPages:'2-3'}]};
 assert.equal(JSON.stringify(R.normalize(base).body).includes('singleSidedPages'),false);
 assert.equal(R.normalize(base).digest,R.normalize({...base,files:[{...base.files[0],singleSidedPages:''}]}).digest);
 assert.equal(R.normalize({...base,files:[{...base.files[0],doubleSided:false,singleSidedPages:'1'}]}).digest,R.normalize({...base,files:[{...base.files[0],doubleSided:false}]}).digest);
 assert.equal(R.normalize(sideA).digest,R.normalize(sideB).digest);
 assert.notEqual(R.normalize(base).digest,R.normalize(sideA).digest);
 assert.notEqual(R.normalize(sideA).digest,R.normalize({...base,files:[{...base.files[0],singleSidedPages:'2'}]}).digest);
 assert.throws(()=>R.normalize({...base,files:[{...base.files[0],singleSidedPages:'0'}]}),/单面页码/);
});
test('deadline helper releases timers and rejects invalid budgets; synchronous CPU limitation explicit',async()=>{
 const P=require('../../shared/fileProcessing');for(const value of ['-1','0','1e3','60001','100junk',undefined])assert.equal(P.snapshotBudget(value),45000);assert.equal(P.snapshotBudget('60000'),60000);
 assert.equal(await P.withTimeout(async()=>42,10),42);await assert.rejects(P.withTimeout(()=>new Promise(()=>{}),1),/超时/);await assert.rejects(P.withTimeout(()=>1,0),/超时/);
});
test('contract copy map and frozen hashes are actual bytes',()=>{
 const base=path.join(root,'协作计划/2026-10-23-一页快印'),v=JSON.parse(fs.readFileSync(path.join(base,'契约/v2.json'))),marker=JSON.parse(fs.readFileSync(path.join(base,'契约/CONTRACT_V2_READY.json'))),crypto=require('crypto');
 const r1=JSON.parse(fs.readFileSync(path.join(base,'契约/v2-r1_READY.json')));
 for(const [f,hash]of Object.entries({...marker.filesSha256,...r1.filesSha256}))assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(base,f))).digest('hex'),hash,f);
 for(const [src,copies]of Object.entries(v.packaging))for(const copy of copies)assert.equal(fs.readFileSync(path.join(root,copy),'utf8'),fs.readFileSync(path.join(root,src),'utf8'),copy);
});
(async()=>{let failed=0;for(const[n,f]of tests){try{await f();console.log('PASS',n)}catch(e){failed++;console.error('FAIL',n,'\n',e.stack)}}console.log(`Revamp A: ${tests.length-failed} passed, ${failed} failed; R/H only`);process.exitCode=failed?1:0;})();

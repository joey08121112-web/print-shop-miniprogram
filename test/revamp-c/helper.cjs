const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http');
const H=require('../../print-helper/helper');
(async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'milo-c-helper-'));
 const config={token:'synthetic_pair_'.padEnd(44,'x'),allowedOrigins:['http://127.0.0.1:8080'],allowedDownloadPrefixes:['https://bucket.myqcloud.com/print-files/order/']};
 let opens=0;
 const deps={stateDir:dir,downloadDir:path.join(dir,'downloads'),download:async()=>{},openFile:async()=>{opens++;throw Error('injected launch result unknown')}};
 function req(server,method,payload,url='/open',host='127.0.0.1:9527') {return new Promise((resolve,reject)=>{const r=http.request({hostname:'127.0.0.1',port:server.address().port,path:url,method,headers:{host,origin:config.allowedOrigins[0],authorization:'Bearer '+config.token,'content-type':'application/json'}},res=>{let b='';res.on('data',c=>b+=c);res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(b)}))});r.on('error',reject);r.end(payload?JSON.stringify(payload):undefined)});}
 let server=H.createHelper(config,deps);await new Promise(r=>server.listen(0,'127.0.0.1',r));let failed=0;
 async function test(n,f){try{await f();console.log('PASS',n)}catch(e){failed++;console.error('FAIL',n,e.stack)}}
 try {
  await test('P36 paired ping reports opener capability; never claims printer online',async()=>{const r=await req(server,'GET',null,'/ping');assert.equal(r.body.mode,'open-only');assert.equal(r.body.printingVerified,false);assert.equal(r.body.downloadConfigured,true);assert(!JSON.stringify(r).includes(config.token))});
  await test('P36 hostile Host denied before network/open',async()=>{assert.equal((await req(server,'GET',null,'/ping','evil.invalid:9527')).status,403);assert.equal(opens,0)});
  const p={operationId:'uncertain_C_0001',name:'21-page.pdf',url:'https://bucket.myqcloud.com/print-files/order/a.pdf',fileKey:JSON.stringify({orderId:'synthetic',quoteVersion:1,copies:2})};
  await test('P37/P38 uncertain context survives restart; changed specification cannot reuse id',async()=>{
   assert.equal((await req(server,'POST',p)).body.code,-1);await new Promise(r=>server.close(r));server=H.createHelper(config,deps);await new Promise(r=>server.listen(0,'127.0.0.1',r));
   assert.match((await req(server,'POST',p)).body.message,/结果待确认/);assert.equal(opens,1);
   assert.match((await req(server,'POST',{...p,fileKey:JSON.stringify({orderId:'synthetic',quoteVersion:1,copies:1})})).body.message,/内容不一致/);assert.equal(opens,1);
  });
 } finally {await new Promise(r=>server.close(r));fs.rmSync(dir,{recursive:true,force:true})}
 console.log(JSON.stringify({passed:3-failed,failed,evidence:'real loopback handler + injected download/openFile, no device launch'}));if(failed)process.exitCode=1;
})().catch(e=>{console.error(e);process.exitCode=1});

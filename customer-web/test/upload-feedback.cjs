const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Core = require('../core');
function harness() {
  const timers = new Map(), requests = [];
  let timerId = 0;
  class XHR {
    constructor() { this.upload = {}; this.headers = {}; requests.push(this); }
    open(method, url) { this.method = method; this.url = url; }
    setRequestHeader(key, value) { this.headers[key] = value; }
    send(body) { this.body = body; }
    abort() { this.onabort(); }
    respond(status, value) { this.status = status; this.responseText = JSON.stringify(value); this.onload(); }
  }
  const window = { MILO_CONFIG: {apiBase:'/api'} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../service.js'),'utf8'), {
    window, MiloWeb:Core, PrintQuote:require('../quote'), location:{origin:'http://localhost'},
    URL, FormData, AbortController, XMLHttpRequest:XHR,
    fetch:async () => ({ok:true,json:async () => ({csrfToken:'synthetic-csrf'})}),
    setTimeout:callback => { timers.set(++timerId,callback); return timerId; },
    clearTimeout:id => timers.delete(id)
  });
  return { service:window.MiloService, requests, timers };
}
const file = new Blob(['synthetic file']); file.name = 'sample.docx';
const ready = () => ({state:'ready',uploadId:'synthetic-upload',pages:5,previewUrl:'/api/file/pdf',uploadedAt:new Date().toISOString()});
async function start(h) {
  const progress=[];
  const result=h.service.prepare(file, value => progress.push(value));
  // Session resolution precedes starting the upload.
  for(let i=0;i<10 && !h.requests.length;i++) await Promise.resolve();
  assert.equal(h.requests.length,1);
  return {progress,result,xhr:h.requests[0]};
}
(async () => {
  {
    const h=harness(), {progress,result,xhr}=await start(h);
    assert.equal(xhr.method,'POST'); assert.equal(xhr.url,'/api/uploads');
    assert.equal(xhr.headers['X-CSRF-Token'],'synthetic-csrf');
    assert.equal(xhr.headers['Content-Type'],undefined); // Browser supplies multipart boundary.
    assert(xhr.body instanceof FormData);
    xhr.upload.onprogress({lengthComputable:true,loaded:25,total:100});
    assert.equal(progress.at(-1).percent,25);
    xhr.upload.onload(); assert.equal(progress.at(-1).stage,'processing');
    let settled=false; result.then(()=>settled=true); await Promise.resolve(); assert.equal(settled,false);
    xhr.respond(200,ready()); assert.equal((await result).pages,5);
    assert.deepEqual(progress.map(p=>p.stage),['connecting','uploading','uploading','processing']);
    assert.equal(h.timers.size,0);
    console.log('PASS 上传百分比来自实际字节，传输完成仍等待服务器核验，保留 CSRF 与 multipart');
  }
  {
    const h=harness(), {result,xhr,progress}=await start(h);
    xhr.upload.onprogress({lengthComputable:false}); assert.equal(progress.at(-1).percent,null);
    xhr.respond(429,{message:'转换服务繁忙，请稍后重试'});
    await assert.rejects(result,e=>e.rejected && /繁忙/.test(e.message)); assert.equal(h.timers.size,0);
    console.log('PASS 无总字节数不虚构百分比，服务繁忙保留可重试错误');
  }
  {
    const h=harness(), {result,xhr}=await start(h);
    xhr.onerror(); await assert.rejects(result,/网络连接中断/); assert.equal(h.timers.size,0);
    const slow=harness(), upload=await start(slow);
    for(const callback of slow.timers.values()) callback();
    await assert.rejects(upload.result,/超时/); assert.equal(slow.timers.size,0);
    console.log('PASS 断网与处理超时均结束等待并释放计时器');
  }
  {
    for(const patch of [{pages:0},{previewUrl:'https://other.example/file'},{uploadedAt:'invalid'}]) {
      const h=harness(), {result,xhr}=await start(h); xhr.respond(200,{...ready(),...patch});
      await assert.rejects(result);
    }
    console.log('PASS 上传进度不绕过页数、文件时效与同源预览校验');
  }
})().catch(error=>{console.error(error);process.exitCode=1;});

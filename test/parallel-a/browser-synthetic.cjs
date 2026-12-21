// Actual admin HTML in a fresh headless browser, synthetic API backed by actual local handlers.
const {chromium}=require('playwright');
const fs=require('fs'),path=require('path'),assert=require('assert/strict'),h=require('./harness.cjs');
(async()=>{
h.reset();const o=h.seed({customer:{nickname:'合成顾客 <script>不执行</script>'},files:[{id:'f1',name:'合成材料_很长很长的文档名称_排版核对与手动双面说明.docx',fileID:'cloud://synthetic-env.bucket/print-files/order/demo/sample.docx',pages:3,copies:1,color:false,doubleSided:false,printRange:'',price:.75,priceCents:75}],pickupTime:'明天10:00',remark:'本地合成订单，禁止真实打印或收退款'});h.state.openid='boss';
await h.call('mini','recordReceipt',{amountCents:100,quoteVersion:1,receiptKey:'synthetic_receipt',receivedAt:new Date(Date.now()-60000).toISOString(),note:'合成多付测试，未发生真实转账'});
await h.call('web','createRefundTask',{amountCents:25,reason:'合成退差任务，未执行真实退款'});
h.seed({_id:'order2',quoteStatus:'pending',quoteVersion:0,totalPriceCents:null,totalPrice:null,pricePending:true,pickupAt:h.appointment(),customer:{nickname:''}});
const browser=await chromium.launch({headless:true,executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});const page=await browser.newPage({viewport:{width:1440,height:1000},deviceScaleFactor:1});const errors=[];page.on('pageerror',e=>errors.push(e.message));
await page.route('https://synthetic.invalid/admin',async route=>{const p=route.request().postDataJSON();const r=await h.handler('adminApi').main({...p,token:await h.adminSession()});await route.fulfill({contentType:'application/json',body:JSON.stringify(r)});});
await page.route('http://127.0.0.1:9527/**',r=>r.abort());
await page.route('http://milo-local.invalid/**',async route=>{const url=new URL(route.request().url());const rel=url.pathname==='/'?'index.html':url.pathname.slice(1);if(!['index.html','quote.js'].includes(rel))return route.fulfill({status:404,body:''});await route.fulfill({contentType:rel.endsWith('.html')?'text/html':'text/javascript',body:fs.readFileSync(path.resolve(__dirname,'../../admin-web',rel))});});
await page.goto('http://milo-local.invalid/',{waitUntil:'networkidle'});
await page.evaluate(()=>{CONFIG.cloudFuncUrl='https://synthetic.invalid/admin';sessionStorage.setItem('admin_secret_key','synthetic-test-key');document.getElementById('setupPage').classList.add('hidden');document.getElementById('mainContent').classList.remove('hidden');document.getElementById('loginPage').classList.add('hidden');const label=document.createElement('div');label.textContent='本地合成数据验证 · 非云端/真实交易/打印验收';label.style='position:fixed;top:0;left:30%;z-index:9999;background:#fef3c7;color:#78350f;padding:8px;font-size:14px';document.body.appendChild(label);});
await page.evaluate(()=>loadOrders());
await page.waitForFunction(()=>document.getElementById('orderGrid').innerHTML.includes('order1'));
const out=path.resolve(__dirname,'../../协作计划/2026-10-22/交付/A');
await page.screenshot({path:path.join(out,'网页-合成订单.png'),fullPage:true});
await page.evaluate(()=>{openFinanceModal('order1');document.getElementById('financeAction').value='completeRefundTask';changeFinanceAction('completeRefundTask')});await page.screenshot({path:path.join(out,'网页-合成人工退款.png'),fullPage:true});
assert(await page.locator('#financeHistory').innerText().then(x=>x.includes('synthetic_receipt')));assert.equal(await page.locator('#financeHistory script').count(),0);
await page.evaluate(()=>closeFinanceModal());await page.evaluate(()=>openPricingModal('order2'));await page.screenshot({path:path.join(out,'网页-合成核价.png'),fullPage:true});assert.equal(await page.locator('#pricingSaveBtn').isDisabled(),true);
await page.setViewportSize({width:390,height:844});await page.screenshot({path:path.join(out,'网页-窄屏核价合成.png'),fullPage:true});assert.deepEqual(errors,[]);console.log(JSON.stringify({evidence:'actual admin-web HTML + actual local handlers + synthetic SDK, headless desktop Chrome',screenshots:4,pageErrors:errors,realCloud:false,realFunds:false,realPrinting:false},null,2));await browser.close();
})().catch(e=>{console.error(e);process.exitCode=1});

// Optional W smoke: run only against C's isolated synthetic project on port9430.
const assert=require('node:assert/strict'),path=require('node:path');
const automator=require('miniprogram-automator');
(async()=>{const mp=await automator.connect({wsEndpoint:'ws://127.0.0.1:9430'});try{
 const page=await mp.currentPage();assert.equal(page.path,'pages/admin/admin');
 await page.waitFor(async()=>{const d=await page.data();return d.isAdmin && d.orders.length===1},15000);
 let d=await page.data();assert.equal(d.orders[0].totalPriceStr,'8.50');assert.match(d.orders[0].files[0].specification,/22 张纸/);assert.equal(d.orders[0].showQuoteEditor,false);
 await page.callMethod('toggleOrder',{currentTarget:{dataset:{id:d.orders[0]._id}}});
 await page.waitFor(async()=>!!(await page.data()).expandedOrders[d.orders[0]._id],5000);
 const info=await mp.systemInfo();
 await mp.screenshot({path:path.resolve(__dirname,'../../协作计划/2026-10-23-一页快印/交付/C/screenshots/微信模拟器-隔离合成管理页.png')});
 console.log(JSON.stringify({passed:1,evidence:'W: actual C admin sources compiled in isolated app using existing AppID; synthetic query only, no cloud initialization',viewport:{width:info.windowWidth,height:info.windowHeight},autoQuoteCollapsed:true,specification:'21 pages x2 duplex =22 sheets /850 cents',realCloud:false,realFunds:false,physicalPrinting:false},null,2));
 }finally{mp.disconnect()}})().catch(e=>{console.error(e);process.exitCode=1});

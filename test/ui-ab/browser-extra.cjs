const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
module.exports=async function({page,out}) {
 const receipts=[];
 const snap=async name=>{await page.evaluate(()=>Promise.allSettled(document.getAnimations().map(a=>a.finished)));await page.screenshot({path:path.join(out,name+'.png'),fullPage:true});receipts.push(name);};
 await page.waitForFunction(()=>document.getElementById('pricingModal').classList.contains('hidden'));
 for(const width of [1280,1440]) {
  await page.setViewportSize({width,height:900});await page.evaluate(()=>{setStatusFilter('all')});await page.waitForFunction(()=>!queryBusy);await page.evaluate(()=>selectOrder('order_000001'));
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
  await snap('电脑'+width+'-列表详情');
  await page.locator('#orderGrid button[onclick^="openFinanceModal("]').click();await page.locator('#financeAction').selectOption('recordReceipt');assert.equal(await page.locator('#finance_amount').inputValue(),'');
  await page.keyboard.press('Tab');assert(await page.evaluate(()=>document.getElementById('financeModal').contains(document.activeElement)));
  for(const shortcut of ['Control+k','Meta+k']) { await page.keyboard.press(shortcut);assert(await page.evaluate(()=>document.getElementById('financeModal').contains(document.activeElement)),'search shortcut escaped modal'); }
  await page.locator('#finance_amount').fill('abc');await page.locator('#financeSave').click();assert(await page.locator('#financeError').innerText());await snap('电脑'+width+'-资金非法输入');
  await page.keyboard.press('Escape');await page.waitForFunction(()=>document.getElementById('financeModal').classList.contains('hidden'));
  await page.evaluate(()=>{selectOrder('order_000003');openPricingModal('order_000003')});await page.locator('#pricingAdjInput').fill('-0.25');await snap('电脑'+width+'-改价窗口');
  await page.evaluate(()=>{orders.find(o=>o._id==='order_000003').revision++;markDraftConflict()});assert(await page.locator('#pricingSaveBtn').isDisabled());assert.equal(await page.locator('#pricingAdjInput').inputValue(),'-0.25');await snap('电脑'+width+'-冲突输入保留');
  await page.keyboard.press('Escape');await page.waitForFunction(()=>document.getElementById('pricingModal').classList.contains('hidden'));
  await page.locator('.connection-config summary').click();await page.locator('#endpointInput').fill('http://synthetic.invalid');await page.getByRole('button',{name:'保存并连接',exact:true}).click();assert.match(await page.locator('#connectionError').innerText(),/HTTPS/);await snap('电脑'+width+'-连接配置校验');await page.locator('.connection-config summary').click();
 }
 await page.emulateMedia({reducedMotion:'reduce'});await page.evaluate(()=>openFinanceModal('order_000001'));assert.equal(await page.locator('#financeModal').evaluate(el=>getComputedStyle(el).animationName),'none');await page.keyboard.press('Escape');await page.waitForFunction(()=>document.getElementById('financeModal').classList.contains('hidden'));
 const palette=await page.evaluate(()=>Object.fromEntries(['--primary','--surface','--card','--selected','--ink','--muted','--line'].map(k=>[k,getComputedStyle(document.documentElement).getPropertyValue(k).trim()])));
 assert.deepEqual(Object.values(palette),['#B85B3B','#F5F4ED','#FFFDF9','#F9ECE5','#1F1E1D','#6B6A63','#E3E0D7']);
 fs.writeFileSync(path.join(out,'browser-extra.json'),JSON.stringify({passed:true,widths:[1280,1440],screenshots:receipts,palette,focusTrap:true,searchShortcutStaysInModal:true,escapeClose:true,invalidMoneyPreserved:true,reducedMotion:true,realCloud:false,realFunds:false},null,2));
 console.log('PASS additional desktop windows, invalid input, focus/Tab/Escape, conflict preservation and reduced motion');
};

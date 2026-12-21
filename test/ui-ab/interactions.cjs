const assert=require('node:assert/strict');
const {load,event}=require('../parallel-b/harness.cjs');
const file={id:'f',name:'测试.pdf',pages:21,copies:1,color:false,doubleSided:true,uploadId:'test',fileID:'test',pageCountSource:'content',pageCountVerified:true,detectStatus:'ready'};
const wait=ms=>new Promise(r=>setTimeout(r,ms));
(async()=>{
 const storage={};let selected=0;
 const {instance:p}=load('pages/home/home.js',{getStorageSync:k=>storage[k],setStorageSync:(k,v)=>storage[k]=structuredClone(v),chooseMessageFile(o){selected++;o.success({tempFiles:[{name:'测试.pdf',path:'/synthetic',size:1}]});}});
 p._uploadAndDetect=()=>{};
 p.applyPreset(event({preset:'color'}));p.chooseFile();assert.equal(selected,1);assert.equal(p.data.files[0].color,true);assert.equal(p.data.files[0].doubleSided,false);assert(p.data.pricePending,'unidentified upload must not have confirmed price');
 p.setData({files:[p.recomputeFile(file)]});p.recalculateTotal();p.openSpecs(event({id:'f'}));
 p.inputPrintRange({...event({id:'f'}),detail:{value:'1-25'}});assert(p.data.pricePending);p.closeSpecs();await wait(50);p.openSpecs(event({id:'f'}));await wait(170);assert.equal(p.data.editingFileId,'f','reopening cancels pending exit');assert.equal(p.data.files[0].printRange,'1-25');
 p.inputPrintRange({...event({id:'f'}),detail:{value:''}});p.updateFileCopies(event({id:'f',action:'plus'}));assert.equal(p.data.totalPriceStr,'8.50');assert.equal(p.data.files[0].summary.totalSheets,22);p.closeSpecs();await wait(180);assert.equal(p.data.editingFileId,'');p.restoreDraft();assert.equal(p.data.files[0].copies,2);
 p.setData({pendingRequest:{state:'unknown'}});p.applyPreset(event({preset:'daily'}));p.chooseFile();p.openSpecs(event({id:'f'}));assert.equal(selected,1);assert.equal(p.data.editingFileId,'');assert.equal(p.data.selectedPreset,'color');
 p.showPrices();assert.equal(p.data.priceRows[1].value,'¥0.40 / 张');p.closeInfo();p.showHelp();await wait(180);assert.equal(p.data.infoSheet,'help','old price-sheet exit must not close newly opened help');p.closeInfo();await wait(180);
 console.log('PASS preset -> real chooser; unknown-price guard; invalid range and draft preservation; 21x2=22/8.50; interruptible sheet exit; pending request blocks edits; shared quote price list');
})().catch(e=>{console.error(e);process.exitCode=1;});

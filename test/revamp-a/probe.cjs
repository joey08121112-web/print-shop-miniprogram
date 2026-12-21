// Existing API probe before v2 freeze; actual handlers, isolated SDK/database.
const assert=require('node:assert/strict');
const h=require('../parallel-a/harness.cjs');
(async()=>{
 h.reset();const reserve=await h.handler('fileLedger').main({action:'reserve',fileName:'probe.docx'});assert.equal(reserve.code,0);assert(reserve.uploadId&&reserve.cloudPath);
 const body=h.createPayload();const row=h.state.collections.fileUploads.find(x=>x._id===body.files[0].uploadId);
 assert.equal((await h.handler('fileLedger').main({action:'confirm',uploadId:row._id,fileID:row.fileID})).code,0);
 const preview=await h.handler('parsePdfPreview').main({uploadId:row._id});assert.equal(preview.pages,3);
 const created=await h.handler('createOrder').main(body);assert.equal(created.code,0);assert.equal(created.totalPriceCents,75);assert.equal(created.pricePending,false);assert.equal(created.quoteVersion,1);
 const replay=await h.handler('createOrder').main(body);assert.equal(replay.orderId,created.orderId);
 const recovered=await h.handler('createOrder').main({action:'getRequestResult',requestId:body.requestId});assert.equal(recovered.state,'succeeded');
 assert.equal((await h.handler('createOrder').main({...body,remark:'changed'})).error,'REQUEST_CONFLICT');
 const o=h.state.collections.orders[0];h.state.openid='other';assert.equal((await h.handler('parsePdfPreview').main({uploadId:row._id})).code,-1);
 assert.equal((await h.query('mini','getOrder',{orderId:o._id})).code,-1);
 h.state.openid='customer';assert.equal((await h.call('mini','recordReceipt',{},o._id)).error,'FORBIDDEN');
 h.state.openid='boss';assert.equal((await h.call('mini','advanceStatus',{expectedRevision:99,nextStatus:'processing'},o._id)).error,'STALE_REVISION');
 assert.equal((await h.call('mini','advanceStatus',{nextStatus:'processing'},o._id)).code,-1);
 console.log(JSON.stringify({evidence:'H: actual handlers + isolated SDK',reserve:{code:reserve.code,hasUploadId:true,hasCloudPath:true},preview,created,recovered,permission:'rejected',changedRequest:'REQUEST_CONFLICT',staleRevision:'STALE_REVISION',unpaidAdvance:'rejected'},null,2));
})().catch(e=>{console.error(e);process.exitCode=1;});

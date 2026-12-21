const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'../..'),base=path.join(root,'协作计划/2026-10-23-一页快印');
const hash=p=>crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
function verify(){
 const ready=JSON.parse(fs.readFileSync(path.join(base,'契约/CONTRACT_V2_READY.json')));
 assert.equal(ready.version,2);assert.equal(ready.status,'CONTRACT_FROZEN_IMPLEMENTATION_PENDING');
 for(const [f,sha]of Object.entries(ready.filesSha256))assert.equal(hash(path.join(base,f)),sha,f);
 // Explicit candidate mode checks the same bytes, but is never a readiness claim.
 const candidate=process.env.MILO_A_VALIDATION_CANDIDATE;
 const marker=JSON.parse(fs.readFileSync(candidate?path.resolve(root,candidate):path.join(base,'交付/A/A_BACKEND_READY.json')));
 assert.equal(marker.status,candidate?'A_VALIDATION_CANDIDATE_NOT_READY':'A_BACKEND_LOCAL_READY_PRODUCTION_PENDING');
 assert.equal(marker.actualHead,require('node:child_process').execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim(),'HEAD changed; revalidate delivery');
 for(const f of ['v2.json','v2.md','CONTRACT_V2_READY.json','v2-r1.json','v2-r1.md','v2-r1_READY.json'])assert(marker.contractSha256[path.relative(root,path.join(base,'契约',f))],'missing v2 contract hash '+f);
 for(const [f,sha]of Object.entries(marker.contractSha256)){assert.equal(hash(path.join(root,f)),sha,f);}
 for(const f of ['shared/quote.js','shared/detectPages.js','shared/fileProcessing.js','shared/orderRequest.js','shared/orderLifecycle.js','shared/orderService.js','cloudfunctions/createOrder/index.js','cloudfunctions/parsePdfPreview/index.js','cloudfunctions/fileLedger/index.js','cloudfunctions/updateOrder/index.js','cloudfunctions/adminApi/index.js'])assert(marker.sourceSha256[f],f+' absent from current source manifest');
 assert(Object.keys(marker.sourceSha256).length>20,'empty/incomplete source manifest');
 for(const [f,sha]of Object.entries(marker.sourceSha256))require('../ui-ab/manifest.cjs').verifySource(f,sha);
 if(!candidate){assert(marker.tests.length);for(const test of marker.tests){assert.equal(test.exitCode,0,test.command);assert(test.evidence);assert(fs.statSync(path.join(root,test.log)).size>0,test.log);}}
 return candidate?'CANDIDATE HASHES VERIFIED, NOT READY':require('../ui-ab/manifest.cjs').overlay()?'HISTORICAL A + CURRENT UI OVERLAY VERIFIED; LOCAL VALIDATION ONLY':'CURRENT A READY HASHES VERIFIED';
}
function verifyHistorical(){
 const old=path.join(root,'协作计划/2026-10-22'),snapshot=path.join(base,'baseline');
 const summary=JSON.parse(fs.readFileSync(path.join(snapshot,'summary.json'))),manifest=JSON.parse(fs.readFileSync(path.join(snapshot,'files.sha256.json')));
 assert.equal(hash(path.join(snapshot,'source-snapshot.tar.gz')),summary.archiveSha256,'protected historical archive');
 const marker=JSON.parse(fs.readFileSync(path.join(old,'交付/A/A_BACKEND_READY.json'))),ready=JSON.parse(fs.readFileSync(path.join(old,'契约/CONTRACT_READY.json')));
 for(const [f,sha]of Object.entries(ready.sha256))assert.equal(hash(path.join(old,'契约',f)),sha,'historical contract '+f);
 for(const [f,sha]of Object.entries(marker.sourceSha256))assert.equal(manifest[f],sha,'historical source vs protected baseline manifest '+f);
 return 'HISTORICAL READY VERIFIED AGAINST BASELINE, NOT CURRENT SOURCE';
}
module.exports={verify,verifyHistorical};
if(require.main===module){console.log(verify());console.log(verifyHistorical());}

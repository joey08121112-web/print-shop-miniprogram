// Current implementation candidate; never rewrite historical READY markers.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {execFileSync,spawnSync}=require('node:child_process');
const root=path.resolve(__dirname,'../..');
const delivery=path.join(root,'交付/图片与PDF统一打印-2026-10-28');
const output=fs.mkdtempSync(path.join(delivery,'regression-'));
const hash=f=>crypto.createHash('sha256').update(fs.readFileSync(path.join(root,f))).digest('hex');
const head=execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim();
const candidate=JSON.parse(fs.readFileSync(path.join(root,'协作计划/2026-10-23-一页快印/交付/A/A_BACKEND_READY.json')));
candidate.status='A_VALIDATION_CANDIDATE_NOT_READY';candidate.actualHead=head;candidate.tests=[];
for(const f of Object.keys(candidate.sourceSha256))candidate.sourceSha256[f]=hash(f);
for(const f of ['shared/printPdf.js','shared/printPdfWorker.js','shared/officeConverter.js','cloudfunctions/createOrder/printPdf.js','cloudfunctions/createOrder/printPdfWorker.js','cloudfunctions/parsePdfPreview/printPdf.js','cloudfunctions/parsePdfPreview/printPdfWorker.js','cloudfunctions/parsePdfPreview/officeConverter.js','office-converter/convert.cjs','office-converter/server.cjs','office-converter/Dockerfile'])candidate.sourceSha256[f]=hash(f);
candidate.scope='Current local PDF conversion implementation; cloud, device, funds, physical printing unverified';
const overlay=JSON.parse(fs.readFileSync(path.join(root,'交付/本地UI-A布局B配色-2026-10-26/UI-OVERLAY.json')));
overlay.actualHead=head;overlay.scope=candidate.scope;
for(const group of ['sourceSha256','protectedSha256'])for(const f of Object.keys(overlay[group]))overlay[group][f]=hash(f);
for(const [f,d] of Object.entries(overlay.changes))d.afterSha256=overlay.sourceSha256[f];
const cp=path.join(output,'A-VALIDATION-CANDIDATE.json'),up=path.join(output,'UI-OVERLAY.json');
fs.writeFileSync(cp,JSON.stringify(candidate,null,2));fs.writeFileSync(up,JSON.stringify(overlay,null,2));
const env={...process.env,MILO_A_VALIDATION_CANDIDATE:cp,MILO_UI_MANIFEST:up,MILO_INTEGRATION_OUTPUT:path.join(output,'browser'),MILO_PDF_TEST_OUTPUT:path.join(output,'pdf-results.json'),MILO_PDF_CONVERSION_OUTPUT:path.join(output,'converted')};
const results=[];
for(const command of [['npm',['test']],['npm',['run','test:print-pdf']],['node',['test/payment-a/run.cjs']]]){
 const start=Date.now(),r=spawnSync(command[0],command[1],{cwd:root,env,encoding:'utf8',timeout:600000,maxBuffer:32*1024*1024});
 const log=command.join(' ').replace(/[^a-z0-9-]/gi,'_')+'.log';
 fs.writeFileSync(path.join(output,log),(r.stdout||'')+(r.stderr||'')+(r.error?'\n'+r.error.stack:''));
 process.stdout.write(r.stdout||'');process.stderr.write(r.stderr||'');
 results.push({command:command.flat().join(' '),exitCode:r.status,error:r.error?.message,ms:Date.now()-start,log});
 if(r.status!==0)break;
}
// Verify the source manifest still describes the exact bytes tested.
for(const [f,h]of Object.entries(candidate.sourceSha256))if(hash(f)!==h)throw Error('Source changed during tests: '+f);
for(const [f,h]of Object.entries(overlay.sourceSha256))if(hash(f)!==h)throw Error('UI changed during tests: '+f);
fs.writeFileSync(path.join(output,'results.json'),JSON.stringify({scope:candidate.scope,results},null,2));
console.log('Evidence:',path.relative(root,output));
if(results.length!==3||results.some(x=>x.exitCode!==0))process.exitCode=1;

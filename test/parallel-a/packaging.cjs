const fs=require('fs'),path=require('path'),assert=require('assert/strict'),vm=require('vm'),{spawnSync}=require('child_process');
const root=path.resolve(__dirname,'../..');let units=0;
for(const [name,dirs] of Object.entries({printPdf:['cloudfunctions/createOrder','cloudfunctions/parsePdfPreview'],printPdfWorker:['cloudfunctions/createOrder','cloudfunctions/parsePdfPreview'],officeConverter:['cloudfunctions/parsePdfPreview'],cloudPrinter:['cloudfunctions/updateOrder','cloudfunctions/adminApi'],quote:['cloudfunctions/createOrder','cloudfunctions/updateOrder','cloudfunctions/adminApi','admin-web'],orderLifecycle:['cloudfunctions/updateOrder','cloudfunctions/adminApi'],orderService:['cloudfunctions/updateOrder','cloudfunctions/adminApi'],orderRequest:['cloudfunctions/createOrder'],detectPages:['cloudfunctions/createOrder','cloudfunctions/parsePdfPreview'],fileProcessing:['cloudfunctions/createOrder','cloudfunctions/parsePdfPreview']}))for(const dir of dirs){assert.equal(fs.readFileSync(path.join(root,dir,name+'.js'),'utf8'),fs.readFileSync(path.join(root,'shared',name+'.js'),'utf8'));units++;}
for(const dir of ['cloudfunctions/updateOrder','cloudfunctions/adminApi','cloudfunctions/createOrder','cloudfunctions/parsePdfPreview'])for(const file of fs.readdirSync(path.join(root,dir)).filter(n=>n.endsWith('.js'))){const src=fs.readFileSync(path.join(root,dir,file),'utf8');assert(!/require\(['"]\.\.\//.test(src),'cross-package require '+dir+'/'+file);const r=spawnSync(process.execPath,['--check',path.join(root,dir,file)],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);units++;}
const html=fs.readFileSync(path.join(root,'admin-web/index.html'),'utf8');for(const [,code]of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g))if(code.trim()){new vm.Script(code);units++;}
const c1=path.join(root,'协作计划/2026-10-22/契约');const hasC1=fs.existsSync(path.join(c1,'CONTRACT_READY.json'));
if(hasC1){const ready=JSON.parse(fs.readFileSync(path.join(c1,'CONTRACT_READY.json')));for(const [f,sha]of Object.entries(ready.sha256)){assert.equal(require('crypto').createHash('sha256').update(fs.readFileSync(path.join(c1,f))).digest('hex'),sha);units++;}}
assert(!html.includes('milo-print-helper'));assert(!/\bexec\s*\(/.test(fs.readFileSync(path.join(root,'print-helper/helper.js'),'utf8')));
console.log((hasC1?'PASS packaging, syntax, frozen contract hash: '+units+' checks;':'PASS packaging, syntax: '+units+' checks; frozen contract hash SKIPPED (协作计划 contract markers are not part of this copy);'),'actual cloud packaging/runtime still unverified');

const v2base=path.join(root,'协作计划/2026-10-23-一页快印');
if(fs.existsSync(path.join(v2base,'契约/CONTRACT_V2_READY.json'))){
 const v2ready=JSON.parse(fs.readFileSync(path.join(v2base,'契约/CONTRACT_V2_READY.json')));
 for(const [f,sha]of Object.entries(v2ready.filesSha256))assert.equal(require('crypto').createHash('sha256').update(fs.readFileSync(path.join(v2base,f))).digest('hex'),sha,f);
 console.log('PASS v2 frozen hashes and detect/budget deployment copies');
}

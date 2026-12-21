// All three frozen deliveries must verify before final local integration. No production writes.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto'),{spawnSync,execFileSync}=require('node:child_process');
const root=path.resolve(__dirname,'../..'),base=path.join(root,'协作计划/2026-10-23-一页快印');
const hash=f=>crypto.createHash('sha256').update(fs.readFileSync(path.resolve(root,f))).digest('hex');
const head=execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim();
function verify(){
 require('../revamp-a/readiness.cjs').verify();
 const pinned={};
 for(const [owner,name,status]of [['B','B_LOCAL_READY.json','B_LOCAL_READY_CONFIGURATION_PENDING'],['C','C_LOCAL_READY.json','C_LOCAL_READY_DEVICE_CONFIGURATION_PENDING']]){
  const filename=path.join(base,'交付',owner,name),marker=JSON.parse(fs.readFileSync(filename));
  assert.equal(marker.status,status,owner+' status');assert.equal(marker.actualHead,head,owner+' HEAD');
  for(const group of ['sourceSha256','contractSha256']){
   assert(marker[group]&&Object.keys(marker[group]).length,owner+' missing '+group);
   for(const [f,h]of Object.entries(marker[group])) { if(group==='sourceSha256')require('../ui-ab/manifest.cjs').verifySource(f,h);else assert.equal(hash(f),h,f); }
  }
  for(const [f,h]of Object.entries(marker.evidenceSha256||{}))assert.equal(hash(f),h,f);
  for(const name of ['v2.json','v2.md','CONTRACT_V2_READY.json','v2-r1.json','v2-r1.md','v2-r1_READY.json'])assert.equal(marker.contractSha256[path.relative(root,path.join(base,'契约',name))],hash(path.join(base,'契约',name)),owner+' '+name);
  pinned[owner]={markerSha256:hash(filename),sourceSha256:marker.sourceSha256};
 }
 const ui=JSON.parse(fs.readFileSync(path.join(base,'交付/B/UI_SHARED_READY.json')));
 assert.equal(ui.status,'UI_SHARED_LOCAL_READY');for(const [f,h]of Object.entries(ui.sourceSha256))require('../ui-ab/manifest.cjs').verifySource(f,h);
 return pinned;
}
const overlayBefore=require('../ui-ab/manifest.cjs').overlay();
const before=verify();console.log('PASS three explicit READY markers, six contract files and shared UI hashes');
const r=spawnSync('npm',['test'],{cwd:root,stdio:'inherit'});if(r.status!==0)process.exit(r.status||1);
assert.deepEqual(verify(),before,'B/C delivery changed during integration');
assert.deepEqual(require('../ui-ab/manifest.cjs').overlay(),overlayBefore,'UI overlay changed during integration');
console.log('LOCAL_AUTOMATED_INTEGRATION_PASSED: R/H/U; visual review and W/C/D/F/P have separate evidence.');

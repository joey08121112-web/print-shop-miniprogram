// Test-only output routing: preserve C's frozen screenshots when re-running the original suites.
const path=require('node:path');
const original=path.resolve;
const root=original(__dirname,'../..');
const frozen=original(root,'协作计划/2026-10-23-一页快印/交付/C/screenshots');
// No legacy default: each ordinary npm test run gets its own fresh evidence folder.
if (!process.env.MILO_INTEGRATION_OUTPUT) {
 const fs=require('node:fs');
 const runs=original(root,'交付/本地UI-A布局B配色-2026-10-26/runs');fs.mkdirSync(runs,{recursive:true});
 process.env.MILO_INTEGRATION_OUTPUT=fs.mkdtempSync(original(runs,'local-'+Date.now()+'-'));
}
const output=original(root,process.env.MILO_INTEGRATION_OUTPUT);
path.resolve=function(...args){const p=original(...args);return p===frozen||p.startsWith(frozen+path.sep)?output+p.slice(frozen.length):p;};
// C's public runner launches seven independent Node processes; keep the routing in those children.
const preload='--require='+JSON.stringify(original(__filename));
if(!(process.env.NODE_OPTIONS||'').includes(__filename))process.env.NODE_OPTIONS=((process.env.NODE_OPTIONS||'')+' '+preload).trim();

// Public C entry: all local checks, actual browser screenshots included.
const {spawnSync}=require('node:child_process'),path=require('node:path');
for(const file of ['workflows.cjs','integration.cjs','helper.cjs','auto-print.cjs','static.cjs','../parallel-a/web.cjs','../parallel-a/helper.cjs','browser.cjs']){
 console.log('SUITE',file);
 const r=spawnSync(process.execPath,[path.resolve(__dirname,file)],{stdio:'inherit',timeout:90000});
 if(r.error)console.error(r.error);
 if(r.status!==0)process.exit(r.status||1);
}
console.log('C_LOCAL_CHECKS_PASSED: 8 suites; R/H/U only, Windows HP physical printing not verified.');

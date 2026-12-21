const tests=[...require('../parallel-b/experience.cjs'),...require('../parallel-b/contract-ui.cjs')];
(async()=>{let failed=0;for(const [n,f]of tests){try{await f();console.log('PASS',n);}catch(e){failed++;console.error('FAIL',n,e.stack);}}console.log(`${tests.length-failed}/${tests.length} compatibility passed`);process.exitCode=failed?1:0;})();

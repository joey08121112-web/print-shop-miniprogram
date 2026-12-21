const tests = [...require('./experience.cjs'), ...require('./contract-ui.cjs'), ...require('./integration.cjs')];
(async () => {
  let failed = 0;
  for (const [name, test] of tests) {
    try { await test(); console.log('PASS', name); }
    catch (err) { failed++; console.error('FAIL', name, '\n', err.stack); }
  }
  console.log(`B tests: ${tests.length - failed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();

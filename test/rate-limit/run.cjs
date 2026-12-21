// 方案一「下单闸门」测试：真实 createOrder main() + parallel-a 测试桩（闸门开启）。
const assert = require('node:assert/strict');
const h = require('../parallel-a/harness.cjs'); // 此桩把 RATE_LIMIT_ENABLED 设为 off
process.env.RATE_LIMIT_ENABLED = '';            // 本套件重新打开闸门

let count = 0, failed = 0;
async function test(name, fn) {
  h.reset();
  try { await fn(); count++; console.log('PASS', name); }
  catch (e) { failed++; console.error('FAIL', name, e.stack); }
}

// 闸门在载荷校验之前运行：闸门放行 + 空载荷 → error='INVALID_ARGUMENT'；闸门拒绝 → error='RATE_LIMITED'。
const P = rid => ({ requestId: rid });
const rid = () => 'rid_' + Math.random().toString(36).slice(2, 12);
const rl = () => h.state.collections.rateLimit || [];
const rlDoc = id => rl().find(d => d._id === id);

(async () => {

const Gate = require('../../cloudfunctions/createOrder/rateLimit');

await test(`U1 单人闸门：30秒窗口内前${Gate.USER_MAX}次连发 → 第${Gate.USER_MAX + 1}次被拦，且不写台账`, async () => {
  h.state.openid = 'c1';
  const attempt = () => h.handler('createOrder').main(P(rid()));
  for (let i = 0; i < Gate.USER_MAX; i++) {
    const r = await attempt();
    assert.equal(r.error, 'INVALID_ARGUMENT', `第${i + 1}次应放行 ` + JSON.stringify(r));
  }
  const rOver = await attempt();
  assert.equal(rOver.error, 'RATE_LIMITED', JSON.stringify(rOver));
  assert.equal(rlDoc('rl-user-c1').count, Gate.USER_MAX);
  assert.equal(h.state.collections.orderRequests.length, 0);
});

await test(`U2 全局闸门：${Gate.GLOBAL_MAX}个不同人放行、第${Gate.GLOBAL_MAX + 1}人被拦；结果查询绕行`, async () => {
  for (let i = 0; i < Gate.GLOBAL_MAX; i++) {
    h.state.openid = 'u' + i;
    const r = await h.handler('createOrder').main(P(rid()));
    assert.equal(r.error, 'INVALID_ARGUMENT', `第${i + 1}人应放行 ` + JSON.stringify(r));
  }
  h.state.openid = 'u' + Gate.GLOBAL_MAX;
  const rOver = await h.handler('createOrder').main(P(rid()));
  assert.equal(rOver.error, 'RATE_LIMITED', JSON.stringify(rOver));
  h.state.openid = 'victim';
  const found = await h.handler('createOrder').main({ action: 'getRequestResult', requestId: 'whatever_001' });
  assert.notEqual(found.error, 'RATE_LIMITED');
  assert.equal(found.state, 'not_found');
});

await test('U3 窗口滚动：30秒过去后名额恢复，计数归一', async () => {
  h.state.openid = 'c2';
  for (let i = 0; i < Gate.USER_MAX; i++) await h.handler('createOrder').main(P(rid()));
  const rOver = await h.handler('createOrder').main(P(rid()));
  assert.equal(rOver.error, 'RATE_LIMITED');
  rlDoc('rl-user-c2').windowStart = Date.now() - 31000; // 模拟时间流逝
  const again = await h.handler('createOrder').main(P(rid()));
  assert.equal(again.error, 'INVALID_ARGUMENT');
  assert.equal(rlDoc('rl-user-c2').count, 1); // 新窗口重新从 1 计数
});

await test('U4 故障保守放行：计数器损坏时绝不误伤顾客', async () => {
  h.state.openid = 'c3';
  h.state.collections.rateLimit = [
    { _id: 'rl-user-c3', count: 'corrupted', windowStart: Date.now() },
    { _id: 'rl-global', count: 'corrupted', windowStart: Date.now() }
  ];
  const r = await h.handler('createOrder').main(P(rid()));
  assert.equal(r.error, 'INVALID_ARGUMENT');      // 通过闸门，未被限流
  assert.equal(rlDoc('rl-user-c3').count, 'corrupted'); // 损坏文档未被写坏
  assert.equal(rlDoc('rl-global').count, 'corrupted');
});

await test('U5 回退开关：RATE_LIMIT_ENABLED=off 完全跳过闸门，零计数文档', async () => {
  process.env.RATE_LIMIT_ENABLED = 'off';
  try {
    h.state.openid = 'c4';
    for (let i = 0; i < 30; i++) {
      const r = await h.handler('createOrder').main(P(rid()));
      assert.equal(r.error, 'INVALID_ARGUMENT', JSON.stringify(r));
    }
    assert.equal(rl().length, 0); // 闸门未写任何计数文档
  } finally { process.env.RATE_LIMIT_ENABLED = ''; }
});

await test('U6 闸门开启时真实下单全流程不受影响', async () => {
  h.state.openid = 'customer';
  const p = h.createPayload();
  const r = await h.handler('createOrder').main(p);
  assert.equal(r.code, 0, r.message);
  assert.equal(h.state.collections.orders.length, 1);
});

console.log({ passed: count, failed, evidence: 'real createOrder main + gate ON' });if (failed) process.exitCode = 1;
})().catch(e => { console.error(e); process.exitCode = 1; });

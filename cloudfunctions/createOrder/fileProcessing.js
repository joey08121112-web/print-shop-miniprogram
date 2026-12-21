// Read/parse deadlines only. Never abandon an in-flight storage write and roll it back.
const PREVIEW_BUDGET_MS = 60000;
const PARSE_TIMEOUT_MS = 8000;
const SNAPSHOT_BUDGET_MS = 45000;
function snapshotBudget(value) {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(n) && n > 0 && n <= 60000 ? n : SNAPSHOT_BUDGET_MS;
}
function timeoutError() {
  return Object.assign(new Error('文件处理超时，请减少文件数量后重试'), { error: 'FILE_PROCESSING_TIMEOUT' });
}
async function withTimeout(work, milliseconds) {
  if (milliseconds <= 0) throw timeoutError();
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(work),
      new Promise((_, reject) => { timer = setTimeout(() => reject(timeoutError()), milliseconds); })
    ]);
  } finally { clearTimeout(timer); }
}
module.exports = { PREVIEW_BUDGET_MS, PARSE_TIMEOUT_MS, SNAPSHOT_BUDGET_MS, snapshotBudget, withTimeout };

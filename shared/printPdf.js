const { Worker } = require('worker_threads');
const path = require('path');
const MAX_BYTES = 20 * 1024 * 1024;
const VERSION = 1;
function run(content, timeoutMs = 8000, inspectOnly = false) {
  if (!Buffer.isBuffer(content) || !content.length || content.length > MAX_BYTES)
    return Promise.reject(Error('文件须非空且不超过 20MB'));
  if (!(timeoutMs > 0)) return Promise.reject(Error('PDF 处理超时，请减少文件数量后重试'));
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'printPdfWorker.js'), {
      workerData: { content, inspectOnly }, resourceLimits: { maxOldGenerationSizeMb: 256 }
    });
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      worker.terminate().finally(() => error ? reject(error) : resolve(value));
    };
    const timer = setTimeout(() => finish(Error('PDF 处理超时，请减少文件数量后重试')), timeoutMs);
    worker.once('message', value => finish(value.error ? Error(value.error) : null,
      value.error ? null : { ...value, pdf: Buffer.from(value.pdf), version: VERSION }));
    worker.once('error', () => finish(Error('PDF 处理失败，请压缩文件或重新导出 PDF 后重试')));
    worker.once('exit', () => { if (!settled) finish(Error('PDF 处理已中断，请重试')); });
  });
}
module.exports = { MAX_BYTES, VERSION, prepare: run, inspect: (content, timeoutMs) => run(content, timeoutMs, true) };

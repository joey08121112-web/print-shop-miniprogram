// 只回收新 fileUploads 集合中的可信资产；旧 pendingFiles 完整保留，不作为删除依据。
// 部署前必须先新建 fileUploads 并禁止所有客户端读写，不能从旧集合批量导入。
// 上传确认、建单与回收共用状态条件更新；任何删除都先检查当前订单引用。
const cloud = require('wx-server-sdk');
const crypto = require('crypto');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;
const RETENTION_HOURS = 24;
const MAX_BATCH = 50;
const BIND_GRACE_MS = 10 * 60 * 1000;

function validFile(fileID, cloudPath, env, prefix) {
  if (typeof fileID !== 'string' || !fileID.startsWith('cloud://') || fileID.length > 200) return false;
  const parts = fileID.slice(8).split('/');
  return parts[0].startsWith(env + '.') && parts.slice(1).join('/') === cloudPath &&
    typeof cloudPath === 'string' && cloudPath.startsWith(prefix);
}

// 包含读取时的确认版本，避免同一毫秒内重复确认后旧扫描仍可清理。
function guard(row) {
  const query = { _id: row._id, state: row.state === undefined ? _.exists(false) : row.state,
    cleanupToken: row.cleanupToken === undefined ? _.exists(false) : row.cleanupToken };
  query.confirmationToken = row.confirmationToken === undefined ? _.exists(false) : row.confirmationToken;
  query.updatedAt = row.updatedAt === undefined ? _.exists(false) : row.updatedAt;
  return query;
}

async function deleteVerified(fileID) {
  const result = await cloud.deleteFile({ fileList: [fileID] });
  const entry = (result.fileList || []).find(e => e && e.fileID === fileID);
  if (!entry || entry.status !== 0) throw new Error('文件删除结果未确认');
}

exports.main = async () => {
  const env = cloud.getWXContext().ENV;
  if (!env) return { code: -1, message: '无法确认当前环境，未执行清理' };
  const stats = { cleaned: 0, released: 0, quarantined: 0, failed: 0, skippedBinding: 0, pendingReview: 0 };
  try {
    const cutoff = new Date(Date.now() - RETENTION_HOURS * 3600 * 1000);
    const bindingCutoff = new Date(Date.now() - BIND_GRACE_MS);
    const [expired, abandoned] = await Promise.all([
      db.collection('fileUploads').where({ createdAt: _.lt(cutoff), state: _.neq('quarantined') }).limit(MAX_BATCH).get(),
      // 建单失败但回滚未确认的快照，不必等上传满 24 小时才恢复。
      db.collection('fileUploads').where({ state: _.in(['binding', 'preparing']), updatedAt: _.lt(bindingCutoff) }).limit(MAX_BATCH).get()
    ]);
    const rows = [...new Map([...(abandoned.data || []), ...(expired.data || [])].map(row => [row._id, row])).values()].slice(0, MAX_BATCH);
    for (const row of rows) {
      const quarantine = async reason => {
        const result = await db.collection('fileUploads').where(guard(row)).update({
          data: { state: 'quarantined', lastError: reason, updatedAt: db.serverDate() }
        });
        const changed = !!(result.stats && result.stats.updated === 1);
        if (changed) stats.quarantined++;
        return changed;
      };
      const allowed = ['reserved', 'uploaded', 'preparing', 'binding', 'bound', 'deleting'];
      if (!allowed.includes(row.state) || !row._openid || typeof row.cloudPath !== 'string' ||
          !row.cloudPath.startsWith('print-files/pending/')) {
        await quarantine('上传记录来源或签发路径异常，保留待人工核验');
        continue;
      }
      if (!row.fileID) {
        // 无法凭签出 URL 失败证明对象不存在；也不借其他记录猜桶来删除。
        // 保留原始路径和身份，隔离后不反复占用扫描批次，待人工核验实际对象。
        if (row.state === 'reserved' || row.state === 'deleting') {
          if (await quarantine('上传未确认，保留签发路径待人工核对，不自动删除对象')) stats.pendingReview++;
        } else {
          await quarantine('文件标识缺失，保留待人工核验');
        }
        continue;
      }
      if (!validFile(row.fileID, row.cloudPath, env, 'print-files/pending/') ||
          (row.snapshotFileID && !validFile(row.snapshotFileID, row.snapshotPath, env, 'print-files/order/')) ||
          (row.printPdfFileID && !validFile(row.printPdfFileID, row.printPdfPath, env, 'print-files/prepared/'))) {
        await quarantine('文件标识、环境或签发路径不符，保留待人工核验');
        continue;
      }
      if ((['binding', 'preparing'].includes(row.state) || (row.state === 'deleting' && row.cleanupToken)) &&
          row.updatedAt && new Date(row.updatedAt).getTime() > bindingCutoff.getTime()) {
        stats.skippedBinding++;
        continue;
      }
      const cleanupToken = crypto.randomBytes(12).toString('hex');
      const claim = await db.collection('fileUploads').where(guard(row))
        .update({ data: { state: 'deleting', cleanupToken, updatedAt: db.serverDate() } });
      if (!claim.stats || claim.stats.updated !== 1) continue;
      const owned = { _id: row._id, state: 'deleting', cleanupToken };
      try {
        // 每个对象分别保护：bound、陈旧 binding、回滚残留也没有绕过引用检查的特例。
        let referenced = false;
        const targets = [...new Set([row.snapshotFileID, row.printPdfFileID, row.fileID].filter(Boolean))];
        for (const fileID of targets) {
          const used = await db.collection('orders').where({ 'files.fileID': fileID }).count();
          if (used.total > 0) { referenced = true; continue; }
          await deleteVerified(fileID);
        }
        await db.collection('fileUploads').where(owned).remove();
        if (referenced || row.state === 'bound') stats.released++;
        else stats.cleaned++;
      } catch (err) {
        await db.collection('fileUploads').where(owned).update({
          data: { cleanupToken: '', lastError: String(err.message || '回收失败').substring(0, 200),
            retryCount: (row.retryCount || 0) + 1, updatedAt: db.serverDate() }
        });
        stats.failed++;
      }
    }
    return { code: 0, scanned: rows.length, ...stats,
      message: `扫描 ${rows.length} 条：回收 ${stats.cleaned}，订单保护释放 ${stats.released}，隔离 ${stats.quarantined}，待核验 ${stats.pendingReview}，失败待重试 ${stats.failed}，处理中跳过 ${stats.skippedBinding}` };
  } catch (err) {
    console.error('cleanupStorage 执行失败:', err);
    return { code: -1, message: '清理未完成，恢复记录已保留，请核对日志后重试' };
  }
};

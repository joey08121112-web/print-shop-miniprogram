// 云函数：fileLedger —— 可信文件台账（P0-A）
// 把「上传资格」与「文件归属」的认定收归服务端，替代旧的「客户端直写 pendingFiles 台账」：
//   reserve：为顾客签发一次性上传位（cloudPath = 服务端生成的不可猜 token + 扩展名，不含原文件名），写台账行并绑定
//            _openid / state=reserved。只有该签发路径的上传才能被本链路接纳。
//   confirm：客户端上传完成（wx.cloud.uploadFile 拿到 fileID）后回报。服务端核对：
//            ① 台账行存在且属于调用者；② fileID 与当前环境同桶；③ fileID 落在签发的 cloudPath 上
//            （路径含 token，他人无从冒用）；④ 文件可实际下载（不把签出 URL 当作存在性证明）。
//            通过后用条件更新（CAS）把 state: reserved → uploaded；此后 createOrder / parsePdfPreview
//            才允许引用。CAS 参与清理互斥：行已被 cleanupStorage 抢成 deleting 时确认必然失败，
//            不会把 deleting 改回 uploaded、也不会返回假成功。
// fileUploads 必须是先设为客户端不可读写的新集合，不能导入旧 pendingFiles 的任意字段。
// 台账同时是 cleanupStorage 的唯一可信清理依据。客户端对 fileUploads 集合无直写权限
// （见《云端安全规则与部署清单.md》），伪造台账行不再可能。
// 状态机：reserved →(confirm CAS) uploaded →(createOrder CAS) binding → bound（订单引用快照）
//                            ↘(cleanupStorage CAS) deleting → 行删除
const cloud = require('wx-server-sdk');
const crypto = require('crypto');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;
const MAX_BYTES = 20 * 1024 * 1024;

const FILE_ID_MAX = 200;      // 与 shared/truncation.js FIELD_CAPS.fileID 一致（超长拒绝，不截断）
const FILE_NAME_MAX = 80;     // 与 FIELD_CAPS.fileName 一致
const MAX_ACTIVE_ROWS = 100;  // 单用户未绑定台账行上限（防灌台账，与订单防灌单同一思路）
const ACTIVE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000; // 只统计近 7 天的未绑定行：过期行交由清理，
                                                  // 不占用用户可签发额度、也不阻拦重新上传
// 登记入口认定的文件类型。sanitizeFileName 截短时靠同一份规则保留扩展名，两处不可各写各的。
const SUPPORTED_EXT_RE = /\.(pdf|docx?|xlsx?|pptx?|jpe?g|png)$/i;

function sanitizeFileName(name) {
  // 台账 fileName 只用于显示与类型判断，不再进存储路径（见 reserve 的 cloudPath）；这里仍清洗路径/控制字符
  // 与 + # &，避免顺带改动已有显示名。
  let s = String(name || '').replace(/[/\\?%*:|"<>\u0000-\u001f+#&]/g, '_').trim();
  if (s.startsWith('.')) s = '_' + s; // 防隐藏文件 / 路径技巧
  if (s.length > FILE_NAME_MAX) {
    // 截短必须保住扩展名：小程序按完整文件名放行，后缀被截掉会让下方类型检查误拒；
    // parsePdfPreview 也靠台账 fileName 的扩展名决定走 Office 转换还是 PDF 直通
    const ext = s.match(SUPPORTED_EXT_RE);
    s = ext ? s.substring(0, FILE_NAME_MAX - ext[0].length).trimEnd() + ext[0] : s.substring(0, FILE_NAME_MAX);
  }
  return s || 'file';
}

// fileID → 云存储路径（cloud://bucket/path → path）
function pathOfFileID(fileID) {
  return String(fileID).replace(/^cloud:\/\//, '').split('/').slice(1).join('/');
}

// fileID 的桶段（cloud://bucket/path → bucket）
function bucketOfFileID(fileID) {
  return String(fileID).replace(/^cloud:\/\//, '').split('/')[0];
}

// 与当前云环境同桶：本环境 fileID 的桶段形如「{envId}.xxx」，用 wxContext.ENV 判定。
// 拿不到环境标识时按不匹配处理（宁可拒绝，不放过跨环境对象）。
function sameEnv(fileID, env) {
  if (!env) return false;
  return bucketOfFileID(fileID).startsWith(env + '.');
}

async function fileExists(fileID) {
  try {
    const result = await cloud.downloadFile({ fileID });
    return Buffer.isBuffer(result.fileContent) && result.fileContent.length > 0 && result.fileContent.length <= MAX_BYTES;
  } catch (err) {
    return false;
  }
}

exports.main = async (event, context) => {
  const wxContext = cloud.getWXContext();
  const openid = wxContext.OPENID;
  const env = wxContext.ENV;
  const ev = event || {};
  if (!openid || !env) return { code: -1, message: '登录状态无效，请重新进入小程序' };

  try {
    if (ev.action === 'reserve') {
      // 防灌台账：本人近 7 天未绑定行（reserved/uploaded/binding）超限则拒绝签发
      const active = await db.collection('fileUploads')
        .where({
          _openid: openid,
          state: _.in(['reserved', 'uploaded', 'preparing', 'binding']),
          createdAt: _.gte(new Date(Date.now() - ACTIVE_WINDOW_MS))
        })
        .count();
      if (active.total >= MAX_ACTIVE_ROWS) {
        return { code: -1, message: '待处理文件过多，请先完成下单或稍后再试' };
      }
      const fileName = sanitizeFileName(ev.fileName);
      if (!SUPPORTED_EXT_RE.test(fileName)) return { code: -1, message: '支持 Word、Excel、PPT、PDF、JPG/JPEG、PNG，请选择支持的文件' };
      if (ev.fileSize !== undefined && (!Number.isSafeInteger(ev.fileSize) || ev.fileSize < 1 || ev.fileSize > MAX_BYTES)) return { code: -1, message: '单个文件须非空且不超过 20MB' };
      // 存储路径只用「随机 token + 白名单扩展名」，不带原文件名：原名里的 + 与 ' 会让 confirm 的下载校验
      // 必然失败（2026-12-18 的 + 63/63、2026-12-19 的 ' 4/4 都卡在 reserved），原名只留在台账 fileName
      // 里做显示与类型判断（parsePdfPreview 按台账扩展名决定走 Office 转换还是 PDF 直通）。
      const ext = fileName.match(SUPPORTED_EXT_RE)[0];
      const cloudPath = `print-files/pending/${crypto.randomBytes(12).toString('hex')}${ext}`;
      const addRes = await db.collection('fileUploads').add({
        data: {
          _openid: openid,
          state: 'reserved',
          cloudPath: cloudPath,
          fileName: fileName,
          fileID: '',
          createdAt: db.serverDate(),
          updatedAt: db.serverDate()
        }
      });
      return { code: 0, uploadId: addRes._id, cloudPath: cloudPath };
    }

    if (ev.action === 'confirm') {
      const uploadId = String(ev.uploadId || '');
      if (uploadId.length > 64) return { code: -1, message: '上传凭证无效' };
      const fileID = String(ev.fileID || '');
      if (!uploadId) return { code: -1, message: '缺少 uploadId' };
      if (!fileID || !fileID.startsWith('cloud://')) return { code: -1, message: '文件标识无效' };
      if (fileID.length > FILE_ID_MAX) return { code: -1, message: '文件标识超长' };
      // 环境约束：只认本环境桶，跨环境/跨桶 fileID 直接拒绝（不因路径相同而放行）
      if (!sameEnv(fileID, env)) return { code: -1, message: '文件标识无效' };

      let row = null;
      try {
        row = (await db.collection('fileUploads').doc(uploadId).get()).data;
      } catch (e) { /* 记录不存在 */ }
      if (!row || row._openid !== openid) {
        return { code: -1, message: '上传记录不存在或无权使用，请重新上传' };
      }
      // 幂等分支也要验证「当前有效状态」：用条件更新探测行此刻仍是 uploaded，
      // 防止按过期快照对已进入 deleting/bound 的行返回成功
      if (row.state === 'uploaded') {
        if (row.fileID !== fileID) return { code: -1, message: '该上传记录已绑定其他文件' };
        if (!(await fileExists(fileID))) return { code: -1, message: '文件已失效，请重新上传' };
        const probe = await db.collection('fileUploads')
          .where({ _id: uploadId, _openid: openid, state: 'uploaded' })
          .update({ data: { confirmationToken: crypto.randomBytes(12).toString('hex'), updatedAt: db.serverDate() } });
        if (!probe.stats || probe.stats.updated !== 1) {
          return { code: -1, message: '该上传记录状态已变化（可能正在清理），请重新上传' };
        }
        return { code: 0, idempotent: true };
      }
      if (row.state !== 'reserved') {
        return { code: -1, message: '该上传记录已失效，请删除文件后重新上传' };
      }
      // 核对①：客户端回报的 fileID 必须落在服务端签发的路径上（路径含不可猜 token）
      if (pathOfFileID(fileID) !== row.cloudPath) {
        return { code: -1, message: '文件标识与上传记录不匹配' };
      }
      // 核对②：文件在本环境真实存在（防未上传 / 已删除的 fileID 入账）
      if (!(await fileExists(fileID))) {
        return { code: -1, message: '文件尚未上传成功或已失效，请重试' };
      }
      // 核对③：CAS 落账。await fileExists 期间行可能被 cleanupStorage 抢成 deleting，
      // 条件更新只在行仍是「本人 + reserved」时成功；失败即让路，绝不把 deleting 改回 uploaded
      const claim = await db.collection('fileUploads')
        .where({ _id: uploadId, _openid: openid, state: 'reserved' })
        .update({ data: { state: 'uploaded', fileID: fileID, confirmationToken: crypto.randomBytes(12).toString('hex'), updatedAt: db.serverDate() } });
      if (!claim.stats || claim.stats.updated !== 1) {
        return { code: -1, message: '该上传记录状态已变化（可能正在清理），请重新上传' };
      }
      return { code: 0 };
    }

    return { code: -1, message: '未知操作' };
  } catch (err) {
    console.error('fileLedger 错误:', err);
    return { code: -1, message: '上传服务暂不可用，请稍后重试或联系店家' };
  }
};

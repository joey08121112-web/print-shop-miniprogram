const crypto = require('node:crypto');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const fail = (status, message) => { throw Object.assign(Error(message), { status }); };
const APP_ID = 'touristappid';

// The WeChat secret and session_key never leave the server. Tests inject only
// the exchange function; production always calls WeChat's fixed HTTPS endpoint.
function installWechat(app, db, limit, options = {}) {
  const appId = process.env.WECHAT_APP_ID || APP_ID;
  const exchange = options.wechatExchange || (async code => {
    const secret = process.env.WECHAT_APP_SECRET;
    if (!secret) fail(503, '小程序登录尚未配置，请联系店主完成接入');
    const url = new URL('https://api.weixin.qq.com/sns/jscode2session');
    url.search = new URLSearchParams({ appid: appId, secret, js_code: code, grant_type: 'authorization_code' });
    let result;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(10000), redirect: 'error' });
      if (!response.ok) fail(502, '微信登录验证暂不可用，请重试');
      result = await response.json();
    } catch (_) { fail(502, '微信登录验证暂不可用，请重试'); }
    if (result.errcode || typeof result.openid !== 'string') fail(401, '微信登录凭证已失效，请重新登录');
    return result.openid;
  });
  const configured = () => !!(options.wechatExchange || process.env.WECHAT_APP_SECRET);
  const profile = owner => ({ nickname: db.prepare('SELECT nickname FROM mini_users WHERE owner=?').get(owner)?.nickname || '', avatarFileID: '' });
  app.get('/api/mini/status', (_req, res) => res.json({ configured: configured(), appId }));
  app.post('/api/mini/login', async (req, res) => {
    limit('wechat-login:' + req.ip, 30, 3600000);
    if (!configured()) fail(503, '小程序登录尚未配置，请联系店主完成接入');
    if (typeof req.body?.code !== 'string' || !/^[A-Za-z0-9_-]{8,512}$/.test(req.body.code)) fail(400, '微信登录凭证格式无效');
    const codeHash = hash(req.body.code);
    if (db.prepare('SELECT 1 FROM mini_login_codes WHERE code_hash=? AND expires>?').get(codeHash, Date.now())) fail(401, '请重新获取微信登录凭证');
    // Reserve before awaiting: concurrent reuse cannot exchange one code twice.
    db.prepare('INSERT OR REPLACE INTO mini_login_codes VALUES(?,?)').run(codeHash, Date.now() + 10 * 60000);
    const openid = await exchange(req.body.code);
    if (typeof openid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(openid)) fail(502, '无法核实微信身份，请重新登录');
    const owner = 'wx:' + hash(appId + ':' + openid);
    db.prepare('INSERT OR IGNORE INTO mini_users(owner,nickname) VALUES(?,?)').run(owner, '');
    const token = crypto.randomBytes(32).toString('base64url'), expires = Date.now() + 7 * 86400000;
    db.prepare('INSERT INTO mini_sessions VALUES(?,?,?)').run(hash(token), owner, expires);
    res.json({ token, userId: owner, userInfo: profile(owner), expiresAt: expires });
  });
  return {
    profile,
    authenticate(req) {
      const auth = req.headers.authorization;
      if (auth === undefined) return null;
      const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(auth);
      const session = match && db.prepare('SELECT * FROM mini_sessions WHERE token_hash=? AND expires>?').get(hash(match[1]), Date.now());
      if (!session) fail(401, '微信会话已过期，请重新登录');
      return { ...session, admin: 0, native: true };
    }
  };
}
module.exports = { installWechat };

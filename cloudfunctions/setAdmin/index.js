// 云函数入口文件 - setAdmin
// 用于设置用户为超级管理员或点位管理员（需凭部署暗号）
const cloud = require('wx-server-sdk');
const Stations = require('./stations');

cloud.init({
  env: cloud.DYNAMIC_CURRENT_ENV
});

const db = cloud.database();

// 云函数入口函数
exports.main = async (event, context) => {
  const wxContext = cloud.getWXContext();
  const openid = wxContext.OPENID;
  const { targetOpenid, secretKey, role, stationId } = event || {};

  // 安全验证：只有知道密钥的人才能设置管理员
  // 请在云函数环境变量中设置 ADMIN_SECRET_KEY
  const validSecretKey = process.env.ADMIN_SECRET_KEY;

  if (!validSecretKey) {
    return {
      code: -1,
      message: '未配置 ADMIN_SECRET_KEY，已拒绝设置管理员'
    };
  }

  if (secretKey !== validSecretKey) {
    return {
      code: -1,
      message: '密钥错误，无权执行此操作'
    };
  }

  let nextRole = 'super_admin';
  let nextStationId = '';
  if (role === 'user') {
    nextRole = 'user';
  } else if (role === 'station_admin') {
    const st = Stations.normalizeStationId(stationId);
    if (!st) return { code: -1, message: '点位管理员须指定有效打印点（s1 / s2）' };
    nextRole = 'station_admin';
    nextStationId = st;
  } else if (role === 'admin' || role === 'super_admin' || !role) {
    nextRole = 'super_admin';
    nextStationId = '';
  } else {
    return { code: -1, message: '无效的角色参数' };
  }

  try {
    // 查找目标用户
    const userResult = await db.collection('users').where({
      _openid: targetOpenid || openid
    }).get();

    if (userResult.data.length === 0) {
      return {
        code: -1,
        message: '用户不存在，请先使用小程序登录'
      };
    }

    await db.collection('users').doc(userResult.data[0]._id).update({
      data: {
        role: nextRole,
        stationId: nextStationId
      }
    });

    return {
      code: 0,
      message: nextRole === 'user' ? '已取消管理员权限' : (nextRole === 'station_admin' ? `已设为打印点（${nextStationId}）管理员` : '超级管理员设置成功'),
      openid: targetOpenid || openid,
      role: nextRole,
      stationId: nextStationId || null
    };
  } catch (err) {
    return {
      code: -1,
      message: err.message
    };
  }
};

// 分享开关：微信默认禁止转发/朋友圈分享，页面必须定义处理函数才会亮起（微信硬规则）。
// 转发一律落到首页；朋友圈分享仅首页开启（朋友圈打开是「单页模式」，落地页不可自定义）。
const SHARE_TITLE = '手机上传文件，宿舍轻松打印';
const pageConfig = require('../../components/milo-print-flow/model')(wx, getApp(), 'home');
pageConfig.onShareAppMessage = function () {
  return { title: SHARE_TITLE, path: '/pages/home/home' };
};
pageConfig.onShareTimeline = function () {
  return { title: SHARE_TITLE };
};
Page(pageConfig);

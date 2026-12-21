// 允许转发给朋友：微信默认关闭，页面必须定义处理函数才会亮起（微信硬规则）。
const SHARE_TITLE = '手机上传文件，宿舍轻松打印';
const pageConfig = require('../../components/milo-print-flow/model')(wx, getApp(), 'mine');
pageConfig.onShareAppMessage = function () {
  return { title: SHARE_TITLE, path: '/pages/home/home' };
};
Page(pageConfig);

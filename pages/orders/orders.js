const MAX_ORDERS = 50;
// 允许转发给朋友：微信默认关闭，页面必须定义处理函数才会亮起（微信硬规则）。
// 订单页含个人数据，转发一律落到首页，不直接转发订单页本身。
const SHARE_TITLE = '手机上传文件，宿舍轻松打印';
const pageConfig = require('../../components/milo-order-flow/model')(wx, getApp(), 'orders', { setTimeout, clearTimeout }, MAX_ORDERS);
pageConfig.onShareAppMessage = function () {
  return { title: SHARE_TITLE, path: '/pages/home/home' };
};
Page(pageConfig);

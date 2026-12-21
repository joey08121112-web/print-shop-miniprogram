// 不依赖设备时区，统一北京时间。历史相对预约不按今天推算。
function beijingTime(value) {
  if (!value) return '日期未记录';
  const date = new Date(value instanceof Date ? value.getTime() : value);
  if (!Number.isFinite(date.getTime())) return '日期未记录';
  const bj = new Date(date.getTime() + 8 * 3600000);
  const pad = n => String(n).padStart(2, '0');
  return `${bj.getUTCFullYear()}-${pad(bj.getUTCMonth() + 1)}-${pad(bj.getUTCDate())} ${pad(bj.getUTCHours())}:${pad(bj.getUTCMinutes())}`;
}
function pickupTime(order) {
  if (order.pickupAt === 'asap') return '尽快打印';
  if (order.pickupAt) return `${beijingTime(order.pickupAt)}（需店家确认）`;
  return order.pickupTime ? `历史预约：${order.pickupTime}（日期未确认）` : '尽快打印';
}
function customer(order) {
  return (order.customer && order.customer.nickname) || `未设置昵称 · 订单 #${(order._id || '').slice(-6).toUpperCase()}`;
}
module.exports = { beijingTime, pickupTime, customer };

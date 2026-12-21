const Display = require('./order-display');
const DAY = 86400000;
function valid(value, now = Date.now()) {
  if (value === 'asap') return true;
  if (!/^\d{4}-\d{2}-\d{2}T(?:0[89]|1\d|2[01]):(?:00|30):00\+08:00$|^\d{4}-\d{2}-\d{2}T22:00:00\+08:00$/.test(value || '')) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && time > now && time <= now + 7 * DAY && Display.beijingTime(time).replace(' ', 'T') === value.slice(0, 16);
}
function slots(now = Date.now()) {
  const shifted = new Date(now + 8 * 3600000);
  const midnight = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) - 8 * 3600000;
  const values = [];
  for (let day = 0; day <= 7; day++) {
    for (let half = 16; half <= 44; half++) {
      const time = midnight + day * DAY + half * 1800000;
      const text = Display.beijingTime(time);
      const value = text.replace(' ', 'T') + ':00+08:00';
      if (valid(value, now)) values.push({ value, label: text + ' 北京时间' });
    }
  }
  return values;
}
module.exports = { slots, valid };

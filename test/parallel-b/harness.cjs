const fs = require('fs');
const vm = require('vm');
const path = require('path');
const { createRequire } = require('module');
const root = path.resolve(__dirname, '../..');
function load(relative, wx = {}, extra = {}) {
  wx = { getStorageSync() { return null; }, setStorageSync() {}, removeStorageSync() {}, ...wx };
  const filename = path.join(root, relative);
  let definition;
  const timers = new Map(); let timerId = 0;
  const app = { globalData: { openid: 'synthetic-user', isAdmin: true }, onReady(cb) { cb(this.globalData); } };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    require: createRequire(filename), getApp: () => app,
    Page: obj => { definition = obj; }, Component: obj => { definition = obj; }, wx,
    console, Date, Promise,
    setTimeout: cb => { timers.set(++timerId, cb); return timerId; }, clearTimeout: id => timers.delete(id),
    ...extra
  }, { filename });
  const defaults=Object.fromEntries(Object.entries(definition.properties || {}).map(([key, spec])=>[key,structuredClone(spec.value)]));
  const instance = { ...definition, ...(definition.methods || {}), data: { ...defaults, ...structuredClone(definition.data || {}) },
    setData(patch, callback) {
      for (const [key, value] of Object.entries(patch)) {
        const parts = key.replace(/\[(\d+)\]/g, '.$1').split('.'); let obj = this.data;
        while (parts.length > 1) { const part = parts.shift(); obj = obj[part] || (obj[part] = {}); }
        obj[parts[0]] = value;
      }
      if (callback) callback();
    }
  };
  return { instance, definition, timers, app };
}
const event = dataset => ({ currentTarget: { dataset } });
const deferred = () => { let resolve, reject; const promise = new Promise((a,b) => { resolve=a; reject=b; }); return {promise,resolve,reject}; };
module.exports = { root, load, event, deferred };

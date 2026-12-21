// 全静态：打开与关闭均立即切换，不等待退场动画；保留 dispose 以清理残留计时器。
const CLOSE_MS = 0;
function isOpen(data) {
  return !!(data.editingFileId || data.infoSheet || data.showProfileModal || data.showShopContact || data.showStaffSheet || data.actionDraft || data.showFileNotice || data.showStationSheet || data.fullOpen || data.editorOpen);
}
function syncTabs(page) {
  if (typeof getCurrentPages === 'function') {
    const pages = getCurrentPages();
    if (pages[pages.length - 1] !== page) return;
  }
  const tabs = page.getTabBar && page.getTabBar();
  if (tabs) tabs.setData({ hidden: isOpen(page.data) });
}
function open(page, key, value, patch = {}) {
  clearTimeout((page._layerTimers || {})[key]);
  page.setData({ [key]: value, [key + 'Closing']: false, ...patch });
  syncTabs(page);
}
function close(page, key, value, patch = {}) {
  page._layerTimers = page._layerTimers || {};
  clearTimeout(page._layerTimers[key]);
  page.setData({ [key]: value, [key + 'Closing']: false, ...patch });
  syncTabs(page);
}
function dispose(page) {
  for (const timer of Object.values(page._layerTimers || {})) clearTimeout(timer);
  page._layerTimers = {};
}
module.exports = { open, close, isOpen, syncTabs, dispose, CLOSE_MS };

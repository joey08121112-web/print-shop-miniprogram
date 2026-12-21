// Local preview only. The future cloud service must enforce the same cutoff independently.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./core'));
  else root.MiloLocalRetention = factory(root.MiloWeb);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Core) {
  function cleanup(db, now = Date.now()) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['orders', 'files'], 'readwrite');
      const orders = tx.objectStore('orders'), files = tx.objectStore('files');
      let expiredFiles = 0;
      const request = orders.openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        const order = cursor.value;
        let changed = false;
        order.files = order.files.map(file => {
          if (file.storageDeletedAt) return file;
          // Pre-policy local demo records lack upload times; their order time is a fallback.
          const uploadedAt = file.uploadedAt || order.createdAt;
          const expiresAt = Core.fileExpiresAt(uploadedAt);
          if (!expiresAt || now < Date.parse(expiresAt)) return file;
          files.delete(order.id + '/' + file.id);
          expiredFiles++; changed = true;
          return { ...file, fileExpiresAt: expiresAt, storageDeletedAt: new Date(now).toISOString(),
            storageStatus: 'expired', retentionClock: file.uploadedAt ? 'uploadedAt' : 'legacyOrderCreatedAt' };
        });
        if (changed) cursor.update(order);
        cursor.continue();
      };
      tx.oncomplete = () => resolve({ expiredFiles });
      tx.onabort = () => reject(Error('本地过期文件清理未完成，请稍后重试；订单数据未删除'));
    });
  }
  return { cleanup };
});

const info = require('../../config/shop-info');
const Layers = require('../../utils/layer-motion');
Component({
  properties: { visible: { type: Boolean, value: false }, info: { type: Object, value: info } },
  data: { qrFailed: false, qrRetry: true, showing: true, copied: false },
  observers: { visible(value) { if (value) { clearTimeout(this._copyTimer); this.setData({ copied: false }); Layers.open(this, 'showing', true); } } },
  lifetimes: { detached() { clearTimeout(this._copyTimer); Layers.dispose(this); } },
  methods: {
    close() { Layers.close(this, 'showing', false); this.triggerEvent('close'); },
    preventBubble() {},
    copyWechat() {
      if (!this.data.info.wechatId) return;
      wx.setClipboardData({
        data: this.data.info.wechatId,
        success: () => {
          clearTimeout(this._copyTimer);
          this.setData({ copied: true });
          this._copyTimer = setTimeout(() => this.setData({ copied: false }), 1800);
          wx.showToast({ title: '已复制，请到微信添加', icon: 'none' });
        },
        fail: () => wx.showToast({ title: '复制失败，请长按微信号手动复制', icon: 'none' })
      });
    },
    onQrError() { this.setData({ qrFailed: true }); },
    retryQr() {
      this.setData({ qrFailed: false, qrRetry: false }, () => this.setData({ qrRetry: true }));
    },
    previewQr() {
      if (!this.data.info.friendQr || this.data.qrFailed) return;
      wx.previewImage({ urls: [this.data.info.friendQr], fail: () => this.onQrError() });
    }
  }
});

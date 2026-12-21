const BackendConfig = require('./config/backend');
const Backend = require('./utils/backend');
const OrderCache = require('./utils/order-cache');
const Stations = require('./shared/stations');
const STATION_STORAGE_KEY = 'milo_selected_station_v1';
App({
  onLaunch(options) {
    this._captureStationFromOptions(options);
    // 版本更新：新版下载完成后弹窗提示，顾客确认即重启用上新版
    if (wx.getUpdateManager) {
      const updateManager = wx.getUpdateManager();
      updateManager.onUpdateReady(() => {
        wx.showModal({
          title: '更新提示',
          content: '新版本已经准备好，是否立即重启应用？',
          success: res => {
            if (res.confirm) updateManager.applyUpdate();
          }
        });
      });
      updateManager.onUpdateFailed(() => {
        wx.showToast({ title: '新版本下载失败', icon: 'none' });
      });
    }

    this.globalData.backend = BackendConfig.mode;
    if (Backend.enabled(this)) { this._initAliyun(); return; }
    if (!wx.cloud) {
      console.error('请使用 2.2.3 或以上的基础库以使用云能力');
      return;
    }
    wx.cloud.init({
      env: 'cloud1-xxxxxx',
      traceUser: true
    });

    // 合并调用：一次云函数同时获取 openid + 用户资料
    this._initUser();
  },

  onShow(options) {
    this._captureStationFromOptions(options);
  },

  _captureStationFromOptions(options) {
    try {
      const q = (options && options.query) || options || {};
      const parsed = Stations.parseStationParam(q);
      if (parsed) {
        this.globalData.launchStationId = parsed;
        if (typeof wx !== 'undefined' && typeof wx.setStorageSync === 'function') {
          wx.setStorageSync(STATION_STORAGE_KEY, parsed);
        }
      }
    } catch (_) {}
  },

  globalData: {
    backend: 'cloud',
    preview: true,
    loginError: '',
    openid: '',
    userInfo: null,
    isAdmin: false,
    isSuperAdmin: false,
    adminRole: 'user',
    stationId: null,
    launchStationId: '',
    ready: false
  },

  // ready 回调队列 — 页面注册回调等待 globalData 就绪
  _readyCallbacks: [],

  // 页面调用此方法，globalData 就绪后立即执行回调
  onReady(callback) {
    if (this.globalData.ready) {
      callback(this.globalData);
    } else {
      this._readyCallbacks.push(callback);
    }
  },

  _notifyReady() {
    this.globalData.ready = true;
    this._readyCallbacks.forEach(cb => cb(this.globalData));
    this._readyCallbacks = [];
  },

  async _initAliyun() {
    try {
      const result = await Backend.client(wx).me();
      result.userInfo.avatarFileID = wx.getStorageSync('milo_aliyun_avatar_' + result.userId) || '';
      Object.assign(this.globalData, { openid: result.userId, userInfo: result.userInfo, isAdmin: false, preview: result.preview, loginError: '' });
      return true;
    } catch (err) {
      Object.assign(this.globalData, { openid: '', isAdmin: false, loginError: err.message || '登录未完成，请重试' });
      return false;
    } finally { this._notifyReady(); }
  },
  retryLogin() { return this._initAliyun(); },

  _initUser() {
    wx.cloud.callFunction({
      name: 'login',
      success: res => {
        const r = (res && res.result) || {};
        const { openid, userInfo, isAdmin } = r;
        const adminInfo = Stations.resolveMiniAdmin(userInfo);
        this.globalData.openid = openid;
        this.globalData.userInfo = userInfo;
        this.globalData.isAdmin = isAdmin === true || adminInfo.isAdmin;
        this.globalData.isSuperAdmin = r.isSuperAdmin !== undefined ? !!r.isSuperAdmin : adminInfo.isSuperAdmin;
        this.globalData.adminRole = r.adminRole || adminInfo.role;
        this.globalData.stationId = r.stationId !== undefined ? r.stationId : adminInfo.stationId;
        // 身份只用于权限，不写入日志。
        this._notifyReady();
        this._prefetchCustomerData();
      },
      fail: err => {
        console.error('登录失败:', err);
        // 失败也标记 ready，让页面可以正常降级
        this._notifyReady();
      }
    });
  },

  _prefetchCustomerData() {
    const openid = this.globalData && this.globalData.openid;
    if (!openid || !wx || !wx.cloud || typeof wx.cloud.callFunction !== 'function') return;
    try {
      const pOrders = wx.cloud.callFunction({
        name: 'updateOrder',
        data: { action: 'queryOwnOrders', data: { limit: 50, cursor: null } }
      });
      if (pOrders && typeof pOrders.then === 'function') {
        pOrders.then(res => {
          const r = (res && res.result) || {};
          if (r.code === 0 && Array.isArray(r.data)) {
            OrderCache.setOwnOrders(wx, openid, {
              data: r.data,
              hasMore: !!r.hasMore,
              nextCursor: r.nextCursor || null
            });
          }
        }).catch(() => {});
      }
    } catch (_) {}
    try {
      const pShop = wx.cloud.callFunction({ name: 'getShopStatus' });
      if (pShop && typeof pShop.then === 'function') {
        pShop.then(res => {
          const r = (res && res.result) || {};
          if (r.code === 0 && typeof r.open === 'boolean') {
            OrderCache.setShopStatus(wx, {
              open: r.open !== false,
              globalOpen: r.globalOpen !== false,
              stations: Array.isArray(r.stations) ? r.stations : [],
              known: true
            });
          }
        }).catch(() => {});
      }
    } catch (_) {}
  }
});

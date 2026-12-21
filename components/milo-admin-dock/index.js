const app = getApp();

const ADMIN_DOCK_TABS = [
  { pagePath: '/pages/home/home', text: '打印', icon: 'tab-print' },
  { pagePath: '/pages/suoyin/suoyin', text: '缩印', icon: 'tab-suoyin' },
  { pagePath: '/pages/orders/orders', text: '记录', icon: 'tab-orders' },
  { pagePath: '/pages/mine/mine', text: '我的', icon: 'tab-mine' },
  { pagePath: '/pages/admin/admin', text: '管理', icon: 'tab-admin', isAdminTab: true }
];

Component({
  properties: {
    hidden: { type: Boolean, value: false }
  },

  data: {
    selected: 4,
    list: ADMIN_DOCK_TABS
  },

  methods: {
    switchTab(e) {
      const { path: url, adminTab } = e.currentTarget.dataset;
      if (!url || adminTab === '1') return;
      if (!(app && app.globalData && app.globalData.isAdmin === true)) return;
      wx.switchTab({ url });
    }
  }
});

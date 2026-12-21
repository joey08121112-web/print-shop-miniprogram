const app = getApp();
const Layers = require('../utils/layer-motion');

const CUSTOMER_TABS = [
  { pagePath: '/pages/home/home', text: '打印', icon: 'tab-print' },
  { pagePath: '/pages/suoyin/suoyin', text: '缩印', icon: 'tab-suoyin' },
  { pagePath: '/pages/orders/orders', text: '记录', icon: 'tab-orders' },
  { pagePath: '/pages/mine/mine', text: '我的', icon: 'tab-mine' }
];

const ADMIN_TAB = { pagePath: '/pages/admin/admin', text: '管理', icon: 'tab-admin', isAdminTab: true };

function sameTabList(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!a[i] || !b[i] || a[i].pagePath !== b[i].pagePath || a[i].text !== b[i].text || a[i].icon !== b[i].icon || !!a[i].isAdminTab !== !!b[i].isAdminTab) {
      return false;
    }
  }
  return true;
}

Component({
  data: {
    selected: 0,
    list: []
  },

  attached() {
    this.updateTabBar();
    if (app && typeof app.onReady === 'function') {
      app.onReady(() => this.updateTabBar());
    }
  },

  pageLifetimes: {
    show() {
      this.updateTabBar();
    }
  },

  methods: {
    updateTabBar() {
      const isAdmin = !!(app && app.globalData && app.globalData.isAdmin === true);
      const list = isAdmin ? [...CUSTOMER_TABS, ADMIN_TAB] : [...CUSTOMER_TABS];
      const pages = typeof getCurrentPages === 'function' ? getCurrentPages() : [];
      const current = pages[pages.length - 1];
      const sel = current ? list.findIndex(i => i.pagePath === '/' + current.route) : -1;
      const nextHidden = Layers.isOpen(current ? current.data : {});
      const patch = {};
      if (!sameTabList(this.data.list, list)) patch.list = list;
      if (sel >= 0 && this.data.selected !== sel) patch.selected = sel;
      if (this.data.hidden !== nextHidden) patch.hidden = nextHidden;
      if (Object.keys(patch).length) this.setData(patch);
    },

    switchTab(e) {
      const { path: url, adminTab } = e.currentTarget.dataset;
      if (!url) return;
      if (adminTab === '1') {
        if (!(app && app.globalData && app.globalData.isAdmin === true)) return;
        const pages = typeof getCurrentPages === 'function' ? getCurrentPages() : [];
        const current = pages[pages.length - 1];
        if (current && '/' + current.route === url) return;
        wx.navigateTo({ url });
        return;
      }
      wx.switchTab({ url });
    }
  }
});

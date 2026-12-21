const app = getApp();
const Quote = require('../../shared/quote');
const Display = require('../../utils/order-display');
const Sync = require('../../utils/page-sync');
const Actions = require('../../utils/order-actions');
const View = require('../../utils/order-view');
const Layers = require('../../utils/layer-motion');
const PagePicker = require('../../utils/page-picker');

const STATUS_LABELS = {
  pending: { label: '待打印', color: '#f59e0b', bgColor: 'rgba(245,158,11,0.1)' },
  processing: { label: '打印中', color: '#3b82f6', bgColor: 'rgba(59,130,246,0.1)' },
  ready: { label: '待取件', color: 'var(--milo-primary)', bgColor: 'var(--milo-selected)' },
  delivered: { label: '已完成', color: '#22c55e', bgColor: 'rgba(34,197,94,0.1)' },
  cancelled: { label: '已取消', color: '#9ca3af', bgColor: 'rgba(156,163,175,0.1)' }
};

const NEXT_STEP = {
  pending: 'processing',
  processing: 'ready',
  ready: 'delivered',
  delivered: null,
  cancelled: null
};

const QUICK_TABS = [
  { key: 'pending', label: '待打印', index: 4 },
  { key: 'processing', label: '打印中', index: 5 },
  { key: 'ready', label: '待取件', index: 6 },
  { key: 'all', label: '全部', index: 0 }
];

const PAGE_SIZE = 20;

const WEEKDAYS_CN = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function beijingDateKey(ms) {
  const t = Number.isFinite(ms) ? ms : Date.now();
  return new Date(t + 8 * 3600000).toISOString().slice(0, 10);
}

function shiftDateKey(dateKey, offsetDays) {
  const baseMs = Date.parse(dateKey + 'T00:00:00Z');
  if (!Number.isFinite(baseMs)) return dateKey;
  return new Date(baseMs + offsetDays * 86400000).toISOString().slice(0, 10);
}

function formatDateCn(dateKey) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateKey || ''))) return String(dateKey || '');
  const parts = dateKey.split('-');
  const m = Number(parts[1]);
  const d = Number(parts[2]);
  const dt = new Date(dateKey + 'T00:00:00Z');
  const wd = Number.isFinite(dt.getTime()) ? WEEKDAYS_CN[dt.getUTCDay()] : '';
  return `${m}月${d}日${wd ? ' ' + wd : ''}`;
}

function fmtCents(cents) {
  const n = Number.isFinite(Number(cents)) ? Number(cents) : 0;
  return (n / 100).toFixed(2);
}

function emptyBucket(extra) {
  return {
    ...(extra || {}),
    count: 0,
    totalCents: 0,
    paidCount: 0,
    paidCents: 0,
    unpaidCount: 0,
    unpaidCents: 0
  };
}

function sumBuckets(list) {
  const acc = emptyBucket();
  for (const item of (list || [])) {
    acc.count += Number(item.count) || 0;
    acc.totalCents += Number(item.totalCents) || 0;
    acc.paidCount += Number(item.paidCount) || 0;
    acc.paidCents += Number(item.paidCents) || 0;
    acc.unpaidCount += Number(item.unpaidCount) || 0;
    acc.unpaidCents += Number(item.unpaidCents) || 0;
  }
  return acc;
}

function dateQueryParams(scope, todayKey) {
  if (!scope) return {};
  const today = todayKey || beijingDateKey(Date.now());
  if (scope === 'today') return { date: today };
  if (scope === '7d') return { dateFrom: shiftDateKey(today, -6), dateTo: today };
  if (scope.startsWith('day:')) return { date: scope.slice(4) };
  if (scope.startsWith('month:')) return { month: scope.slice(6) };
  return {};
}

function buildRevenueView(ledger, scope, ledgerTab, legacyFallback) {
  const todayKey = (ledger && ledger.todayKey) || beijingDateKey(Date.now());
  const yesterdayKey = (ledger && ledger.yesterdayKey) || shiftDateKey(todayKey, -1);

  if (!ledger) {
    const rev = legacyFallback && Number.isSafeInteger(legacyFallback.revenueCents) ? legacyFallback.revenueCents : 0;
    const cnt = legacyFallback && Number.isSafeInteger(legacyFallback.completedCount) ? legacyFallback.completedCount : 0;
    const isLegacy = !!legacyFallback;
    return {
      ready: isLegacy,
      legacy: isLegacy,
      scope: 'today',
      scopeKind: 'today',
      title: `今日营业额 · ${formatDateCn(todayKey)}`,
      amountStr: isLegacy ? fmtCents(rev) : '--',
      count: cnt,
      deltaText: isLegacy ? '云端升级 updateOrder 后可看每日全量账本' : '正在同步云端营业额…',
      deltaTone: 'flat',
      paidStr: isLegacy ? fmtCents(rev) : '--',
      paidSub: isLegacy ? `${cnt} 单已完成` : '同步中',
      unpaidStr: isLegacy ? '0.00' : '--',
      unpaidSub: isLegacy ? '待更新统计' : '同步中',
      unpaidHasGap: false,
      allTimeStr: isLegacy ? fmtCents(rev) : '--',
      allTimeSub: isLegacy ? `已完成 ${cnt} 单` : '云端全量',
      sevenDayStr: isLegacy ? fmtCents(rev) : '--',
      rows: []
    };
  }

  const dailyList = Array.isArray(ledger.daily) ? ledger.daily : [];
  const monthlyList = Array.isArray(ledger.monthly) ? ledger.monthly : [];
  const dailyMap = new Map(dailyList.map(d => [d.date, d]));
  const todayBucket = ledger.today || dailyMap.get(todayKey) || emptyBucket({ date: todayKey });
  const yesterdayBucket = ledger.yesterday || dailyMap.get(yesterdayKey) || emptyBucket({ date: yesterdayKey });
  const allTime = ledger.allTime || sumBuckets(dailyList);

  const sevenDays = [];
  for (let i = 0; i < 7; i++) {
    const dk = shiftDateKey(todayKey, -i);
    sevenDays.push(dailyMap.get(dk) || emptyBucket({ date: dk }));
  }
  const sevenSum = sumBuckets(sevenDays);

  let active = todayBucket;
  let title = `今日营业额 · ${formatDateCn(todayKey)}`;
  let scopeKind = 'today';
  let deltaText = '';
  let deltaTone = 'flat';

  if (scope === '7d') {
    active = sevenSum;
    scopeKind = '7d';
    title = `近 7 天营业额 · ${shiftDateKey(todayKey, -6).slice(5)} 至 今日`;
    deltaText = `日均 ¥${fmtCents(Math.round(sevenSum.totalCents / 7))}`;
    deltaTone = sevenSum.totalCents > 0 ? 'up' : 'flat';
  } else if (scope === 'all') {
    active = allTime;
    scopeKind = 'all';
    title = '开店全部历史营业额';
    const rate = allTime.totalCents > 0 ? Math.round((allTime.paidCents / allTime.totalCents) * 100) : 0;
    deltaText = allTime.totalCents > 0 ? `入账率 ${rate}%` : '暂无历史记录';
    deltaTone = rate >= 90 ? 'up' : 'flat';
  } else if (scope && scope.startsWith('day:')) {
    const dk = scope.slice(4);
    const d = dailyMap.get(dk) || emptyBucket({ date: dk });
    active = d;
    scopeKind = dk === todayKey ? 'today' : 'custom';
    title = `${formatDateCn(dk)}${dk === todayKey ? '（今日）' : (dk === yesterdayKey ? '（昨天）' : '')} 营业额`;
    if (d.count === 0) {
      deltaText = '当日无下单';
      deltaTone = 'flat';
    } else if (d.unpaidCents > 0) {
      deltaText = `待核 ¥${fmtCents(d.unpaidCents)}`;
      deltaTone = 'warn';
    } else {
      deltaText = '当日已结清';
      deltaTone = 'up';
    }
  } else if (scope && scope.startsWith('month:')) {
    const mk = scope.slice(6);
    const m = monthlyList.find(x => x.month === mk) || emptyBucket({ month: mk, daysCount: 0 });
    active = m;
    scopeKind = 'custom';
    title = `${mk} 月营业额`;
    deltaText = `${m.daysCount || 0} 个营业日`;
    deltaTone = 'flat';
  } else {
    const diff = todayBucket.totalCents - yesterdayBucket.totalCents;
    if (todayBucket.totalCents === 0 && yesterdayBucket.totalCents === 0) {
      deltaText = '今日暂无新单';
      deltaTone = 'flat';
    } else if (diff > 0) {
      deltaText = `比昨日 +¥${fmtCents(diff)}`;
      deltaTone = 'up';
    } else if (diff < 0) {
      deltaText = `比昨日 -¥${fmtCents(-diff)}`;
      deltaTone = 'flat';
    } else {
      deltaText = '与昨日持平';
      deltaTone = 'flat';
    }
  }

  let rows = [];
  if (ledgerTab === 'monthly') {
    const maxC = Math.max(100, ...monthlyList.map(m => Number(m.totalCents) || 0));
    rows = monthlyList.map(m => {
      const total = Number(m.totalCents) || 0;
      const paid = Number(m.paidCents) || 0;
      const unpaid = Number(m.unpaidCents) || 0;
      return {
        key: m.month,
        kind: 'month',
        label: `${m.month} 月（${m.daysCount || 0} 天）`,
        isToday: false,
        count: Number(m.count) || 0,
        amountStr: fmtCents(total),
        paidPct: total > 0 ? Math.min(100, Math.round((paid / maxC) * 100)) : 0,
        unpaidPct: total > 0 ? Math.min(100, Math.round((unpaid / maxC) * 100)) : 0,
        stateText: !m.count ? '无订单' : (unpaid > 0 ? `待核 ¥${fmtCents(unpaid)}（${m.unpaidCount}单）` : '已结清'),
        hasUnpaid: unpaid > 0,
        isEmpty: !m.count,
        selected: scope === 'month:' + m.month
      };
    });
  } else {
    const srcDays = ledgerTab === 'allDays' ? (dailyList.length ? dailyList : [todayBucket]) : sevenDays;
    const maxC = Math.max(100, ...srcDays.map(d => Number(d.totalCents) || 0));
    rows = srcDays.map(d => {
      const total = Number(d.totalCents) || 0;
      const paid = Number(d.paidCents) || 0;
      const unpaid = Number(d.unpaidCents) || 0;
      const isToday = d.date === todayKey;
      const isYest = d.date === yesterdayKey;
      return {
        key: d.date,
        kind: 'day',
        label: formatDateCn(d.date) + (isYest ? ' · 昨天' : ''),
        isToday,
        count: Number(d.count) || 0,
        amountStr: fmtCents(total),
        paidPct: total > 0 ? Math.min(100, Math.round((paid / maxC) * 100)) : 0,
        unpaidPct: total > 0 ? Math.min(100, Math.round((unpaid / maxC) * 100)) : 0,
        stateText: !d.count ? '无订单' : (unpaid > 0 ? `待核 ¥${fmtCents(unpaid)}（${d.unpaidCount}单）` : '已结清'),
        hasUnpaid: unpaid > 0,
        isEmpty: !d.count,
        selected: (scope === 'today' && isToday) || scope === 'day:' + d.date
      };
    });
  }

  return {
    ready: true,
    legacy: false,
    scope: scope || 'today',
    scopeKind,
    title,
    amountStr: fmtCents(active.totalCents),
    count: Number(active.count) || 0,
    deltaText,
    deltaTone,
    paidStr: fmtCents(active.paidCents),
    paidSub: `${Number(active.paidCount) || 0} 单已结`,
    unpaidStr: fmtCents(active.unpaidCents),
    unpaidSub: (Number(active.unpaidCount) || 0) > 0 ? `${active.unpaidCount} 单待核` : '已全部结清',
    unpaidHasGap: (Number(active.unpaidCents) || 0) > 0,
    allTimeStr: fmtCents(allTime.totalCents),
    allTimeSub: `共 ${Number(allTime.count) || 0} 单`,
    sevenDayStr: fmtCents(sevenSum.totalCents),
    rows
  };
}

const ADMIN_FILE_PRINT_LABELS = {
  done: '已打印',
  printing: '打印中',
  queued: '等待中',
  failed: '失败'
};

function findProgressFile(progress, file, idx) {
  if (!progress || !Array.isArray(progress.files) || !progress.files.length) return null;
  if (file && file.id) {
    const byId = progress.files.find(pf => pf && pf.id && pf.id === file.id);
    if (byId) return byId;
  }
  const byIndex = progress.files.find(pf => pf && pf.index === idx);
  return byIndex || progress.files[idx] || null;
}

// 打印电脑领走任务后每分钟至少报一次进度（与云函数 STALE_SENT_MS 一致）：
// sent 状态超过 10 分钟没动静 = 打印电脑中途断了（比如修打印机时重启了电脑），这次任务不会再自己继续。
const PRINT_JOB_STALE_MS = 10 * 60 * 1000;
const FILE_RETENTION_MS = 24 * 60 * 60 * 1000;
function isPrintJobInterrupted(job) {
  if (!job || job.status !== 'sent') return false;
  const ms = Date.parse((job.progress && job.progress.updatedAt) || job.sentAt || '');
  return Number.isFinite(ms) && Date.now() - ms > PRINT_JOB_STALE_MS;
}
function isPrintJobActive(job) {
  return !!(job && (job.status === 'queued' || (job.status === 'sent' && !isPrintJobInterrupted(job))));
}
// 能否「重新打印」（只补打勾选的文件）：打印中或待取件、文件还没过 24 小时、当前没有任务在跑。与云函数 queuePrint 的规则一致。
function canReprintOrder(order, view) {
  if (!order || (view && view.cancellationNeedsAttention)) return false;
  if (order.status !== 'processing' && order.status !== 'ready') return false;
  if (order.status === 'processing' && !(order.paymentMode === 'offline' || order.paymentStatus === 'confirmed')) return false;
  if (order.status === 'ready' && !(order.printJob && order.printJob.status)) return false;
  const createdMs = Date.parse(order.createdAt);
  if (Number.isFinite(createdMs) && Date.now() - createdMs > FILE_RETENTION_MS) return false;
  return !isPrintJobActive(order.printJob);
}
const REPRINT_STATE_TEXT = { done: '已打印', printing: '没打完', failed: '没打完', queued: '没打印', skipped: '上次没选', none: '还没打印' };
const COVER_STATE_TEXT = { done: '上次已打印', printing: '上次没打完', pending: '上次没打成', skipped: '上次免封面' };
// 「重新打印」弹窗的勾选行：默认只勾没打完的文件；封面只在上次没打成时才默认勾。
function buildReprintOptions(order, files, isSingleSheet) {
  const job = order.printJob || null;
  const progress = job && job.progress && typeof job.progress === 'object' ? job.progress : null;
  const list = progress && Array.isArray(progress.files) ? progress.files : [];
  const subset = !!(job && Array.isArray(job.fileIds));
  const coverStatus = job && job.includeCoverSheet === false ? 'skipped' : String((progress && progress.coverStatus) || '');
  return {
    cover: !job ? !isSingleSheet : (job.includeCoverSheet !== false && coverStatus !== 'done'),
    coverText: !job ? '这单还没有打印记录' : (COVER_STATE_TEXT[coverStatus] || '上次没打成'),
    files: files.map((f, idx) => {
      const entry = f.id ? list.find(pf => pf && pf.id === f.id) : null;
      const state = !job || !progress ? 'none' : ((entry && entry.status) || (subset ? 'skipped' : 'queued'));
      return {
        id: f.id,
        label: `${idx + 1}. ${f.name}`,
        sub: `${f.briefSpec || ''} · ${REPRINT_STATE_TEXT[state] || '未打印'}`,
        checked: state !== 'done' && state !== 'skipped'
      };
    })
  };
}

function formatPrintJobBase(job, filesCount) {
  if (!job || !job.status) {
    return { printJobTone: '', printJobLabel: '', printJobBusy: false, printProgressPct: 0, printProgressText: '', printCurrentFile: '' };
  }
  const time = job.finishedAt ? Display.beijingTime(job.finishedAt).slice(-5) : (job.sentAt ? Display.beijingTime(job.sentAt).slice(-5) : '');
  const noCover = job.includeCoverSheet === false;
  const progress = job.progress && typeof job.progress === 'object' ? job.progress : null;
  const total = (progress && Number.isFinite(Number(progress.totalFiles)) && Number(progress.totalFiles) > 0)
    ? Number(progress.totalFiles)
    : (Number.isFinite(Number(filesCount)) && Number(filesCount) > 0 ? Number(filesCount) : 0);
  const completed = (progress && Number.isFinite(Number(progress.completedFiles)))
    ? Math.max(0, Math.min(total || 999, Number(progress.completedFiles)))
    : 0;
  const currentName = (progress && progress.currentFileName) ? String(progress.currentFileName) : '';

  if (job.status === 'queued') {
    const pinned = Number(job.priority) > 0;
    const baseLabel = total > 0
      ? `已加入打印队列（共 ${total} 个文件${noCover ? ' · 免封面' : ''}），等待电脑领取…`
      : (noCover ? '已加入电脑打印队列（免封面），等待出纸…' : '已加入电脑打印队列，等待出纸…');
    const label = pinned ? `已置顶 · ${baseLabel}` : baseLabel;
    return {
      printJobTone: 'info',
      printJobLabel: label,
      printJobBusy: true,
      printProgressPct: 0,
      printProgressText: total > 0 ? `0/${total}` : '',
      printCurrentFile: ''
    };
  }
  if (job.status === 'sent') {
    if (progress) {
      const phase = progress.phase || '';
      if (phase === 'printing') {
        const idxDisplay = Math.min(total || (completed + 1), completed + 1);
        const pct = total > 0 ? Math.round((completed / total) * 100) : 0;
        const label = total > 0
          ? (completed > 0
            ? `已打印 ${completed}/${total} · 正在打：${currentName || ('第 ' + idxDisplay + ' 个文件')}`
            : `正在打印第 ${idxDisplay}/${total} 个文件${currentName ? ' · ' + currentName : ''}`)
          : (currentName ? `正在打印：${currentName}` : '正在打印…');
        return {
          printJobTone: 'info',
          printJobLabel: label,
          printJobBusy: true,
          printProgressPct: pct,
          printProgressText: total > 0 ? `${completed}/${total}` : '',
          printCurrentFile: currentName
        };
      }
      if (phase === 'cover') {
        return {
          printJobTone: 'info',
          printJobLabel: total > 0 ? `正文 ${total}/${total} 已印完 · 正在打防混封面` : '正文已印完 · 正在打防混封面',
          printJobBusy: true,
          printProgressPct: 95,
          printProgressText: total > 0 ? `${total}/${total} · 封面` : '封面',
          printCurrentFile: '防混纸封面页'
        };
      }
      if (phase === 'downloading') {
        return {
          printJobTone: 'info',
          printJobLabel: total > 0 ? `打印电脑已领单 · 准备第 1/${total} 个文件…` : '打印电脑已领单 · 正在准备文件…',
          printJobBusy: true,
          printProgressPct: 5,
          printProgressText: total > 0 ? `0/${total}` : '',
          printCurrentFile: currentName
        };
      }
      if (phase === 'done') {
        return {
          printJobTone: 'info',
          printJobLabel: total > 0 ? `全部 ${total}/${total} 个文件已印完，正在回报状态…` : '已发送完毕，正在回报状态…',
          printJobBusy: true,
          printProgressPct: 100,
          printProgressText: total > 0 ? `${total}/${total}` : '100%',
          printCurrentFile: ''
        };
      }
    }
    const dev = job.printerName ? `（${job.printerName}）` : '';
    return {
      printJobTone: 'info',
      printJobLabel: `已发往打印机${dev}${noCover ? '（免封面）' : ''}，正在打印…`,
      printJobBusy: true,
      printProgressPct: total > 0 ? Math.round((completed / total) * 100) : 0,
      printProgressText: total > 0 ? `${completed}/${total}` : '',
      printCurrentFile: currentName
    };
  }
  if (job.status === 'printed') {
    const coverText = noCover ? '（免封面 · 省1张）' : '（含防混封面）';
    const doneHead = total > 0 ? `全部 ${total}/${total} 个文件已打印` : '全部文件已打印';
    return {
      printJobTone: 'success',
      printJobLabel: `${doneHead}${time ? ' · ' + time : ''}${coverText}，请核对实物`,
      printJobBusy: false,
      printProgressPct: 100,
      printProgressText: total > 0 ? `${total}/${total}` : '100%',
      printCurrentFile: ''
    };
  }
  if (job.status === 'failed') {
    const partial = progress && completed > 0 && total > 0 ? `（已印 ${completed}/${total}）` : '';
    return {
      printJobTone: 'danger',
      printJobLabel: `自动打印失败${partial}：${job.message || '请检查打印机或重试'}`,
      printJobBusy: false,
      printProgressPct: total > 0 ? Math.round((completed / total) * 100) : 0,
      printProgressText: total > 0 ? `${completed}/${total}` : '',
      printCurrentFile: currentName
    };
  }
  return { printJobTone: '', printJobLabel: '', printJobBusy: false, printProgressPct: 0, printProgressText: '', printCurrentFile: '' };
}

// 在基础状态条之上叠加打印机异常：暂停中（会自动继续）→ 红条提示；打印电脑中途断了 → 红条 + 可以重新打印。
function formatPrintJob(job, filesCount) {
  const base = formatPrintJobBase(job, filesCount);
  if (!job || job.status !== 'sent') return base;
  const alert = job.alert && !job.alert.resolvedAt ? job.alert : null;
  if (alert && isPrintJobInterrupted(job)) {
    return { ...base, printJobTone: 'danger', printJobBusy: false, printJobLabel: `打印电脑已断开，这次任务停在「${alert.fileName || '打印中途'}」没有完成 · 请点「重新打印」` };
  }
  if (alert) {
    return { ...base, printJobTone: 'danger', printAlertShort: alert.label || '异常', printJobLabel: `⚠ 打印机${alert.label || '异常'}，已暂停在「${alert.fileName || '当前文件'}」· 处理好后自动继续（最多等 30 分钟）` };
  }
  if (isPrintJobInterrupted(job)) {
    return { ...base, printJobTone: 'danger', printJobBusy: false, printJobLabel: '打印电脑已断开（超过 10 分钟没动静），这次任务没有完成 · 请点「重新打印」' };
  }
  return base;
}

// 打印异常提醒用的订阅消息模板：与顾客的「下单成功」通知是同一条（备忘录任务提醒）。
const PRINT_ALERT_TEMPLATE = 'esqwD6QCpY6TF0H_BW0d-nWMpyYffKava45krI1-qNQ';
// 公共弹窗的动作（打开 / 提交 / 收起…）；本页只在外面包一层「重新打印」。
const AdminActions = Actions.bind(wx, app);

Page({
  ...AdminActions,
  data: {
    orders: [],
    actionDraft: null, actionBusy: false, pendingActionNotice: false,
    loading: true,
    syncBusy: false, syncError: '', lastSyncedAt: '',
    isAdmin: false,
    isSuperAdmin: true,
    adminRole: 'super_admin',
    adminStationId: '',
    adminRoleLabel: '',
    adminStations: [],
    adminStationFilter: 'all', // super_admin only: 'all' | 's1' | 's2' | 'legacy'
    shopOpenStatus: true,
    statusLabels: STATUS_LABELS,
    quickTabs: QUICK_TABS,
    printerStatus: { configured: false, online: false, lastSeenAt: null, printerName: '', printers: [] },
    // 打印异常提醒：还剩几条可发（微信一次性订阅）；当前暂停中的打印机异常（顶部小标变红）
    alertCredits: 0, printAlertLabel: '', printAlertText: '',
    printingId: '',
    hasMore: true,
    loadingMore: false,
    filter: 'pending', orderIdSearch: '', filters: ['all','financial','cancellation','printable','pending','processing','ready','delivered','cancelled'],
    filterLabels: ['全部任务','待核查','取消待审','待打印队列','待打印','打印中','待取件','已完成','已取消'], filterIndex: 4, expandedOrders: {},
    adminListExpanded: false,
    filesSheetOrder: null,
    revenueScope: 'today',
    revenueLedgerOpen: false,
    revenueLedgerTab: '7d',
    orderDateScope: '',
    orderDateLabel: '',
    revenue: buildRevenueView(null, 'today', '7d'),
    reviewFlags: {} // 必须由老板在核对材料后勾选，编辑任何报价字段即清除
  },

  _offset: 0,

  _pollInterval() {
    const list = (this.data && this.data.orders) || [];
    return list.some(o => o && o.printJobActive === true) ? 5000 : 15000;
  },

  onLoad() {
    app.onReady((data) => {
      const isAdmin = data.isAdmin === true;
      const isSuperAdmin = data.isSuperAdmin !== undefined ? !!data.isSuperAdmin : (data.adminRole !== 'station_admin');
      const adminStationId = data.stationId || '';
      const adminRole = data.adminRole || (isSuperAdmin ? 'super_admin' : 'station_admin');
      this._authDenied = !isAdmin;
      this.setData({
        isAdmin,
        isSuperAdmin,
        adminRole,
        adminStationId,
        adminRoleLabel: isSuperAdmin ? '超级管理员' : (adminStationId ? `${adminStationId.replace(/^s/, '')}号打印点 · 管理员` : '点位管理员')
      });
      if (isAdmin && this._syncActive) {
        this.loadAdminContext();
        Sync.start(this, () => this.loadOrders(), { setTimeout, clearTimeout }, () => this._pollInterval());
      } else {
        this.setData({ loading: false });
      }
    });
  },

  loadAdminContext() {
    if (this._authDenied || app.globalData.isAdmin !== true) return Promise.resolve(null);
    if (!wx || !wx.cloud || typeof wx.cloud.callFunction !== 'function') return Promise.resolve(null);
    return wx.cloud.callFunction({
      name: 'updateOrder',
      data: { action: 'getAdminContext' }
    }).then(res => {
      const r = res && res.result;
      if (r && r.code === 0) {
        const isSuperAdmin = r.isSuperAdmin === true;
        const adminStationId = r.stationId || '';
        const list = Array.isArray(r.stations) ? r.stations : [];
        const mine = adminStationId ? list.find(s => s && s.id === adminStationId) : null;
        const curFilter = isSuperAdmin ? this.data.adminStationFilter : adminStationId;
        const filterStation = curFilter && curFilter !== 'all' && curFilter !== 'legacy' ? list.find(s => s && s.id === curFilter) : null;
        const shopOpenStatus = isSuperAdmin
          ? (filterStation ? filterStation.open !== false : r.globalOpen !== false)
          : (mine ? mine.open !== false : r.globalOpen !== false);
        this.setData({
          isSuperAdmin,
          adminRole: r.role || (isSuperAdmin ? 'super_admin' : 'station_admin'),
          adminStationId,
          adminStations: list,
          shopOpenStatus,
          adminRoleLabel: isSuperAdmin
            ? '超级管理员'
            : ((mine && mine.name ? mine.name : `${adminStationId.replace(/^s/, '')}号打印点`) + ' · 管理员')
        });
      }
      return r;
    }).catch(() => null);
  },

  selectAdminStationFilter(e) {
    if (!this.data.isSuperAdmin) return;
    const id = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id) || 'all';
    if (id === this.data.adminStationFilter) return;
    const list = this.data.adminStations || [];
    const st = id !== 'all' && id !== 'legacy' ? list.find(s => s && s.id === id) : null;
    this.setData({
      adminStationFilter: id,
      ...(st ? { shopOpenStatus: st.open !== false } : {})
    });
    this._pageDepth = 1;
    Sync.start(this, () => this.loadOrders(), { setTimeout, clearTimeout }, () => this._pollInterval());
  },

  toggleAdminStationOpen() {
    if (this._authDenied || app.globalData.isAdmin !== true) return;
    if (!wx || !wx.cloud || typeof wx.cloud.callFunction !== 'function') return;
    const nextOpen = !this.data.shopOpenStatus;
    const isSuper = this.data.isSuperAdmin;
    const filter = this.data.adminStationFilter;
    const targetStationId = isSuper ? (filter !== 'all' && filter !== 'legacy' ? filter : '') : this.data.adminStationId;
    const target = targetStationId ? targetStationId : 'global';
    wx.cloud.callFunction({
      name: 'updateOrder',
      data: { action: 'setStationStatus', data: { target, stationId: targetStationId, open: nextOpen } }
    }).then(res => {
      const r = res && res.result;
      if (r && r.code === 0) {
        this.setData({
          shopOpenStatus: r.open !== false,
          ...(Array.isArray(r.stations) ? { adminStations: r.stations } : {})
        });
        if (wx.showToast) wx.showToast({ title: r.message || (nextOpen ? '已开启营业' : '已切换休息'), icon: 'none' });
      } else if (wx.showToast) {
        wx.showToast({ title: (r && r.message) || '切换失败', icon: 'none' });
      }
    }).catch(() => {
      if (wx.showToast) wx.showToast({ title: '网络异常，请重试', icon: 'none' });
    });
  },

  tapReassignStation(e) {
    if (!this.data.isSuperAdmin) return;
    const orderId = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id;
    const order = (this.data.orders || []).find(o => o && o._id === orderId);
    const list = (this.data.adminStations || []).filter(s => s && s.id !== (order && order.stationId));
    if (!order || !list.length || !wx || typeof wx.showActionSheet !== 'function') return;
    wx.showActionSheet({
      itemList: list.map(s => `转派至 ${s.name}`),
      success: res => {
        const picked = list[res.tapIndex];
        if (!picked) return;
        wx.cloud.callFunction({
          name: 'updateOrder',
          data: { action: 'reassignStation', orderId, data: { targetStationId: picked.id, expectedRevision: order.revision || 0 } }
        }).then(r => {
          const out = r && r.result;
          if (out && out.code === 0) {
            if (wx.showToast) wx.showToast({ title: out.message || `已转派至${picked.name}`, icon: 'success' });
            this.loadOrders();
          } else if (wx.showToast) {
            wx.showToast({ title: (out && out.message) || '转派失败', icon: 'none' });
          }
        }).catch(() => {
          if (wx.showToast) wx.showToast({ title: '转派失败，请重试', icon: 'none' });
        });
      }
    });
  },

  onShow() {
    this.restoreAction();
    this._syncActive = true;
    this.refreshPrintAlertSetting();
    if (this.data.isAdmin) Sync.start(this, () => this.loadOrders(), { setTimeout, clearTimeout }, () => this._pollInterval());
  },

  onHide() { Sync.stop(this); },
  onUnload() { this.onHide(); Layers.dispose(this); },

  loadPrinterStatus() {
    if (this._authDenied || app.globalData.isAdmin !== true) return Promise.resolve(null);
    if (!wx || !wx.cloud || typeof wx.cloud.callFunction !== 'function') return Promise.resolve(null);
    return wx.cloud.callFunction({
      name: 'updateOrder',
      data: { action: 'getPrinterStatus' }
    }).then(res => {
      const r = res && res.result;
      if (r && r.code === 0) {
        this.setData({
          printerStatus: {
            configured: !!r.configured,
            online: !!r.online,
            lastSeenAt: r.lastSeenAt || null,
            printerName: r.printerName || '',
            printers: Array.isArray(r.printers) ? r.printers : []
          },
          // 「打印异常提醒」还剩几条可发（旧云函数不返回这个字段时保持原值）
          ...(Number.isSafeInteger(r.alertCredits) ? { alertCredits: r.alertCredits } : {})
        });
      }
      return r;
    }).catch(() => null);
  },

  tapPrinterStatus() {
    const p = this.data.printerStatus || {};
    const msg = this.data.printAlertText
      ? this.data.printAlertText
      : (p.online
        ? `打印电脑已连线${p.printerName ? '（' + p.printerName + '）' : ''}，点「点击打印」立即出纸并自动通知取件`
        : (p.configured
          ? '打印电脑当前未在线，点「点击打印」会先排队，连线后自动出纸'
          : '尚未绑定打印电脑；可先手动打印，连好电脑助手后就能一键出纸'));
    if (wx && wx.showToast) wx.showToast({ title: msg, icon: 'none', duration: 3000 });
  },

  loadRevenueLedger() {
    if (this._authDenied || app.globalData.isAdmin !== true) return Promise.resolve(null);
    if (!wx || !wx.cloud || typeof wx.cloud.callFunction !== 'function') return Promise.resolve(null);
    const stParam = this.data.isSuperAdmin && this.data.adminStationFilter && this.data.adminStationFilter !== 'all'
      ? { stationId: this.data.adminStationFilter }
      : {};
    return wx.cloud.callFunction({
      name: 'updateOrder',
      data: Object.keys(stParam).length ? { action: 'queryStatistics', data: stParam } : { action: 'queryStatistics' }
    }).then(res => {
      const r = res && res.result;
      if (r && r.code === 0) {
        if (r.ledger) {
          this._revenueLedger = r.ledger;
          this._legacyRevenueStats = null;
        } else {
          this._revenueLedger = null;
          this._legacyRevenueStats = {
            revenueCents: Number.isSafeInteger(r.revenueCents) ? r.revenueCents : 0,
            completedCount: Number.isSafeInteger(r.completedCount) ? r.completedCount : 0
          };
        }
        this.setData({
          revenue: buildRevenueView(this._revenueLedger, this.data.revenueScope, this.data.revenueLedgerTab, this._legacyRevenueStats)
        });
      }
      return r;
    }).catch(() => null);
  },

  toggleRevenueLedger() {
    this.setData({ revenueLedgerOpen: !this.data.revenueLedgerOpen });
  },

  selectRevenueLedgerTab(e) {
    const tab = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.tab) || '7d';
    if (!['7d', 'allDays', 'monthly'].includes(tab)) return;
    if (tab === this.data.revenueLedgerTab) return;
    this.setData({
      revenueLedgerTab: tab,
      revenue: buildRevenueView(this._revenueLedger, this.data.revenueScope, tab, this._legacyRevenueStats)
    });
  },

  selectRevenueScope(e) {
    const target = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.scope) || 'today';
    if (!['today', '7d', 'all'].includes(target)) return;
    if (Object.keys(this._dirtyOrders || {}).length) {
      if (wx && wx.showToast) wx.showToast({ title: '请先处理或放弃改价草稿', icon: 'none' });
      return;
    }
    const todayKey = (this._revenueLedger && this._revenueLedger.todayKey) || beijingDateKey(Date.now());
    let nextOrderDateScope = '';
    let nextOrderDateLabel = '';
    if (target === 'today') {
      nextOrderDateScope = 'today';
      nextOrderDateLabel = `当前只看今日（${formatDateCn(todayKey)}）的订单`;
    } else if (target === '7d') {
      nextOrderDateScope = '7d';
      nextOrderDateLabel = '当前只看近 7 天的订单';
    }
    const needReload = nextOrderDateScope !== this.data.orderDateScope;
    const patch = {
      revenueScope: target,
      orderDateScope: nextOrderDateScope,
      orderDateLabel: nextOrderDateLabel,
      revenue: buildRevenueView(this._revenueLedger, target, this.data.revenueLedgerTab, this._legacyRevenueStats)
    };
    if (needReload) {
      Sync.stop(this);
      this.setData({ ...patch, orders: [], nextCursor: null, reviewFlags: {} });
      this._offset = 0;
      this._pageDepth = 1;
      Sync.start(this, () => this.loadOrders(), { setTimeout, clearTimeout }, () => this._pollInterval());
    } else {
      this.setData(patch);
    }
  },

  selectRevenueRow(e) {
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {};
    const key = ds.key;
    const kind = ds.kind || 'day';
    const label = ds.label || key;
    if (!key) return;
    if (Object.keys(this._dirtyOrders || {}).length) {
      if (wx && wx.showToast) wx.showToast({ title: '请先处理或放弃改价草稿', icon: 'none' });
      return;
    }
    const todayKey = (this._revenueLedger && this._revenueLedger.todayKey) || beijingDateKey(Date.now());
    let nextRevScope = '';
    let nextOrderDateScope = '';
    let nextOrderDateLabel = '';
    let nextFilter = this.data.filter;
    let nextFilterIndex = this.data.filterIndex;

    if (kind === 'month') {
      nextRevScope = 'month:' + key;
      nextOrderDateScope = 'month:' + key;
      nextOrderDateLabel = `当前只看 ${key} 月的订单`;
      if (nextFilter === 'pending') {
        nextFilter = 'all';
        nextFilterIndex = 0;
      }
    } else {
      const isToday = key === todayKey;
      nextRevScope = isToday ? 'today' : ('day:' + key);
      nextOrderDateScope = isToday ? 'today' : ('day:' + key);
      nextOrderDateLabel = isToday
        ? `当前只看今日（${formatDateCn(key)}）的订单`
        : `当前只看 ${label} 的订单`;
      if (!isToday && nextFilter === 'pending') {
        nextFilter = 'all';
        nextFilterIndex = 0;
      }
    }

    Sync.stop(this);
    this.setData({
      revenueScope: nextRevScope,
      orderDateScope: nextOrderDateScope,
      orderDateLabel: nextOrderDateLabel,
      filter: nextFilter,
      filterIndex: nextFilterIndex,
      orders: [],
      nextCursor: null,
      reviewFlags: {},
      revenue: buildRevenueView(this._revenueLedger, nextRevScope, this.data.revenueLedgerTab, this._legacyRevenueStats)
    });
    this._offset = 0;
    this._pageDepth = 1;
    Sync.start(this, () => this.loadOrders(), { setTimeout, clearTimeout }, () => this._pollInterval());
  },

  clearOrderDateScope() {
    if (Object.keys(this._dirtyOrders || {}).length) {
      if (wx && wx.showToast) wx.showToast({ title: '请先处理或放弃改价草稿', icon: 'none' });
      return;
    }
    Sync.stop(this);
    this.setData({
      revenueScope: 'today',
      orderDateScope: '',
      orderDateLabel: '',
      orders: [],
      nextCursor: null,
      reviewFlags: {},
      revenue: buildRevenueView(this._revenueLedger, 'today', this.data.revenueLedgerTab, this._legacyRevenueStats)
    });
    this._offset = 0;
    this._pageDepth = 1;
    Sync.start(this, () => this.loadOrders(), { setTimeout, clearTimeout }, () => this._pollInterval());
  },

  loadOrders(append) {
    if (this._authDenied || app.globalData.isAdmin !== true) return Promise.resolve(false);
    append = append === true;
    if (append && this._syncRequest) return this._syncRequest.promise;
    const offset = append ? this._offset : 0;
    this.setData({ loadingMore: !!append });
    if (!append) {
      this.loadPrinterStatus();
      this.loadRevenueLedger();
    }
    const dateScopeParams = dateQueryParams(this.data.orderDateScope, this._revenueLedger && this._revenueLedger.todayKey);
    return Sync.run(this, async () => {
      const rows=[];
      let cursor=append ? this.data.nextCursor : null;
      let res;
      const pages=append ? 1 : Math.max(1,this._pageDepth || 1);
      const stParam = this.data.isSuperAdmin && this.data.adminStationFilter && this.data.adminStationFilter !== 'all'
        ? { stationId: this.data.adminStationFilter }
        : {};
      for(let page=0;page<pages;page++) {
        res=await wx.cloud.callFunction({name:'updateOrder',data:{action:'queryAllOrders',data:{
          limit:PAGE_SIZE,cursor,filter:this.data.filter,...stParam,...dateScopeParams,...(/^[A-Za-z0-9]{6}$/.test(this.data.orderIdSearch.trim())?{orderCode:this.data.orderIdSearch.trim()}:{orderId:this.data.orderIdSearch.trim() || undefined})
        }}});
        if(!res.result || res.result.code!==0)throw Error((res.result && res.result.message) || '加载失败');
        rows.push(...res.result.data);cursor=res.result.nextCursor;
        if(!res.result.hasMore)break;
      }
      res={result:{...res.result,data:rows}};
      return res;
    }, res => {
      const newOrders = (res.result.data || []).map(order => {
        let label = STATUS_LABELS[order.status] || STATUS_LABELS.pending;
        if (order.status === 'pending') label = { ...label, label: '待打印' };
        const next = NEXT_STEP[order.status];
        const nextLabel = ({processing:'手动标记打印中',ready:'手动标已印好',delivered: order.pickupMode === 'delivery' ? '确认已送达' : '取件完成'})[next] || '';

        const createdAtStr = Display.beijingTime(order.createdAt);
        const isCancelled = order.status === 'cancelled';
        const effectiveJob = (!isCancelled && order.printJob && order.printJob.status !== 'cancelled') ? order.printJob : null;
        const jobProgress = effectiveJob && effectiveJob.progress && typeof effectiveJob.progress === 'object' ? effectiveJob.progress : null;
        // 上次是「只补打部分文件」时，进度清单里只有那几个文件：不在清单里的不按序号去猜状态。
        const jobSubset = effectiveJob && Array.isArray(effectiveJob.fileIds) ? effectiveJob.fileIds : null;
        const files = (order.files || []).map((f, fIdx) => {
          const tags = this.fileSpecTags(f);
          const pf = jobSubset && !jobSubset.includes(f.id) ? null : findProgressFile(jobProgress, f, fIdx);
          const printFileStatus = pf && ADMIN_FILE_PRINT_LABELS[pf.status] ? pf.status : '';
          const printFileStatusLabel = printFileStatus ? ADMIN_FILE_PRINT_LABELS[printFileStatus] : '';
          return {
            ...f,
            ...tags,
            printFileStatus,
            printFileStatusLabel,
            priceStr: Number.isSafeInteger(f.priceCents) ? (f.priceCents / 100).toFixed(2) : '未知',
            specification: this.fileSpecification(f),
            briefSpec: this.fileBriefSpec(f),
            editPages: f.pages == null ? '' : String(f.pages), editRange: f.printRange || '',
            editCopies: String(f.copies), editColor: !!f.color, editColorPages: f.colorPages || '', editDoubleSided: !!f.doubleSided,
            editSingleSidedPages: f.singleSidedPages || ''
          };
        });
        const printSummary = this.orderPrintSummary(files);
        const allSheetsKnown = files.length > 0 && files.every(f => Number.isSafeInteger(f._totalSheets) && f._totalSheets > 0);
        const totalSheets = allSheetsKnown ? files.reduce((sum, f) => sum + f._totalSheets, 0) : null;
        const isSingleSheet = totalSheets === 1;

        const view = View.decorate(order);
        const pj = formatPrintJob(effectiveJob, files.length);
        const jobActive = isPrintJobActive(effectiveJob);
        const printJobPriority = Number(effectiveJob && effectiveJob.priority) > 0 ? Number(effectiveJob.priority) : 0;
        const canPrioritizePrint = !!(effectiveJob && effectiveJob.status === 'queued' && !view.cancellationNeedsAttention &&
          (order.status === 'processing' || (order.status === 'ready' && effectiveJob.reprint === true)));
        const canReprint = canReprintOrder(order, view);
        const canQueuePrint = !view.cancellationNeedsAttention && (
          (order.status === 'pending' && (order.paymentMode === 'offline' || !!view.canAdvance)) ||
          (order.status === 'processing' && (order.paymentMode === 'offline' || order.paymentStatus === 'confirmed') && !jobActive)
        );
        const printBtnLabel = order.status === 'pending'
          ? '点击打印'
          : (order.printJob && order.printJob.status === 'failed' ? '重新打印' : '重新发送打印');

        return this._withQuotePreview({
          ...view,
          ...pj,
          canQueuePrint,
          printJobActive: jobActive,
          canPrioritizePrint,
          printJobPriority,
          // 「重新打印」：打印失败 / 打印电脑中途断了 / 待取件订单补打一份（只补勾选的文件）
          canReprint,
          reprintOptions: canReprint ? buildReprintOptions(order, files, isSingleSheet) : null,
          printBtnLabel,
          label: { ...label, label: order.displayStatus === '打印中' ? '打印中' : (order.displayStatus || label.label) },
          next,
          nextLabel,
          createdAtStr,
          customerName: Display.customer(order), pickupTimeStr: Display.pickupTime(order),
          _remoteFingerprint: JSON.stringify(order), remoteConflict: false,
          files,
          printSummary,
          totalSheets,
          isSingleSheet,
          pricePending: order.status === 'pending' && order.paymentStatus !== 'confirmed' ? !Quote.isApproved(order) : !!order.pricePending,
          totalPriceStr: Number.isSafeInteger(order.totalPriceCents) ? (order.totalPriceCents / 100).toFixed(2) : '金额未知',
          orderIdShort: order._id ? order._id.slice(-6).toUpperCase() : '------',
          stationTagLabel: order.stationName || (order.stationId ? `${String(order.stationId).replace(/^s/, '')}号打印点` : (this.data.isSuperAdmin ? '历史单' : '')),
          canReassignStation: !!(this.data.isSuperAdmin && !['delivered', 'cancelled'].includes(order.status) && !jobActive && (this.data.adminStations || []).length >= 2),
          quoteTime: order.quoteApprovedAt ? Display.beijingTime(order.quoteApprovedAt) : '',
          canPrice: !!(order.capabilities && order.capabilities.canPrice), quoteApproved: Quote.isApproved(order),
          autoPriced: Quote.isApproved(order) && order.quoteApprovedBy === 'auto',
          showQuoteEditor: !!(order.capabilities && order.capabilities.canPrice) &&
            (!(Quote.isApproved(order) && order.quoteApprovedBy === 'auto') || !!(this._expandedEditors && this._expandedEditors[order._id])),
          canConfirmPay: !!(order.capabilities && (order.capabilities.canConfirmFulfillment || order.capabilities.canConfirmZeroPayment)),
          editDeliveryFeeMode: order.deliveryFeeMode === 'manual' ? 'manual' : 'auto',
          editDeliveryFee: String(order.deliveryFee == null ? 0 : order.deliveryFee),
          editAdjustment: String(order.adjustment == null ? 0 : order.adjustment)
        });
      });

      const reviewFlags = { ...this.data.reviewFlags };
      const refreshed = newOrders.map(remote => {
        const local = this.data.orders.find(o => o._id === remote._id);
        if (local && this._dirtyOrders && this._dirtyOrders[remote._id]) {
          const conflict = local._remoteFingerprint !== remote._remoteFingerprint;
          if (conflict) reviewFlags[remote._id] = false;
          return { ...local, remoteConflict: local.remoteConflict || conflict };
        }
        reviewFlags[remote._id] = false;
        return remote;
      });
      const ids = new Set(refreshed.map(o => o._id));
      const tail = this.data.orders.filter(o => !ids.has(o._id) && this._dirtyOrders && this._dirtyOrders[o._id]).map(o=>{
        reviewFlags[o._id]=false;return {...o,remoteConflict:true};
      });
      const orders = append ? this.data.orders.concat(refreshed.filter(o => !this.data.orders.some(x => x._id === o._id))) : refreshed.concat(tail);
      this._offset = append ? offset + newOrders.length : newOrders.length;
      this._pageDepth = Math.max(1, Math.ceil(this._offset / PAGE_SIZE));
      // 当前因打印机异常暂停中的那一单：顶部小标变红提示
      const alertOrder = orders.find(o => o.printJobActive && o.printAlertShort);
      this.setData({ orders, loading: false, loadingMore: false,
        hasMore: !!res.result.hasMore, nextCursor: res.result.nextCursor || null, reviewFlags,
        printAlertLabel: alertOrder ? alertOrder.printAlertShort : '', printAlertText: alertOrder ? alertOrder.printJobLabel : '' });
    });
  },

  // 一键发送订单到已连接的电脑打印机（免二次确认弹窗，点长条附防混封面，点右端「免封面」跳过封面省纸）
  async sendToPrinter(e) {
    if (this._authDenied || app.globalData.isAdmin !== true) return;
    if (this.data.printingId) return;
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {};
    const id = ds.id;
    const order = this.data.orders.find(o => o._id === id);
    if (!order || !order.canQueuePrint) return;
    // 点「打印」顺手再攒一条异常提醒额度（之前勾过「总是保持以上选择」才会静默生效）
    this.autoTopUpPrintAlert();
    const includeCoverSheet = !(ds.cover === '0' || ds.cover === 0 || ds.cover === false || ds.cover === 'false');

    const ps = this.data.printerStatus || {};
    this.setData({ printingId: id });
    try {
      const opId = 'qp_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
      const res = await wx.cloud.callFunction({
        name: 'updateOrder',
        data: {
          action: 'queuePrint',
          orderId: id,
          data: {
            operationId: opId,
            expectedRevision: order.revision || 0,
            expectedQuoteVersion: order.quoteVersion || 0,
            includeCoverSheet
          }
        }
      });
      const r = (res && res.result) || {};
      if (r.code !== 0) {
        throw new Error(r.message || '发送打印失败');
      }
      const coverMismatch = !includeCoverSheet && r.printJob && r.printJob.includeCoverSheet !== false;
      if (wx && wx.showToast) {
        if (coverMismatch) {
          wx.showToast({ title: '云函数 updateOrder 尚未更新，本次仍将附封面', icon: 'none', duration: 3200 });
        } else {
          const toastTitle = includeCoverSheet
            ? (ps.online ? '已发送到打印机（含防混封面）' : '已加入打印队列，电脑上线自动出纸')
            : (ps.online ? '已免封面直接打印（省1张）' : '已加入免封面打印队列');
          wx.showToast({ title: toastTitle, icon: 'success' });
        }
      }
      await this.loadOrders();
    } catch (err) {
      if (wx && wx.showToast) {
        wx.showToast({ title: (err && err.message) || '发送打印失败', icon: 'none', duration: 2800 });
      }
    } finally {
      this.setData({ printingId: '' });
    }
  },

  // 排队中的订单「插队打印 / 取消插队」（规则 A：最新插队的最先打，取消后恢复原排队位置）
  async togglePrintPriority(e) {
    if (this._authDenied || app.globalData.isAdmin !== true) return;
    if (this.data.printingId) return;
    const ds = (e && e.currentTarget && e.currentTarget.dataset) || {};
    const id = ds.id;
    const order = this.data.orders.find(o => o._id === id);
    if (!order || !order.canPrioritizePrint) return;
    const prioritize = ds.prioritize === '1' || ds.prioritize === 1 || ds.prioritize === true || ds.prioritize === 'true';
    const expectedRevision = ds.revision !== undefined && ds.revision !== '' && Number.isSafeInteger(Number(ds.revision))
      ? Number(ds.revision)
      : (order.revision || 0);
    this.setData({ printingId: id });
    try {
      const res = await wx.cloud.callFunction({
        name: 'updateOrder',
        data: {
          action: 'prioritizePrint',
          orderId: id,
          data: { prioritize, expectedRevision }
        }
      });
      const r = (res && res.result) || {};
      if (r.code !== 0) {
        throw new Error(r.message || (prioritize ? '插队失败' : '取消插队失败'));
      }
      if (wx && wx.showToast) {
        wx.showToast({ title: r.message || (prioritize ? '已置顶，下一单优先打印' : '已取消插队'), icon: 'success' });
      }
      await this.loadOrders();
    } catch (err) {
      if (wx && wx.showToast) {
        wx.showToast({ title: (err && err.message) || (prioritize ? '插队失败' : '取消插队失败'), icon: 'none', duration: 2800 });
      }
    } finally {
      this.setData({ printingId: '' });
    }
  },

  // 「重新打印」走公共弹窗提交；点「开始补打」同样顺手攒一条异常提醒额度（微信要求在点击事件里同步发起）
  submitAction(e) {
    const d = this.data.actionDraft;
    if (d && d.action === 'reprint') this.autoTopUpPrintAlert();
    return AdminActions.submitAction.call(this, e);
  },

  // ===== 打印异常提醒（微信一次性订阅：点一次「允许」只能发一条）=====
  tapPrintAlertBell() { this.requestPrintAlertSubscribe(false); },
  // 店主之前勾了「总是保持以上选择」才静默再攒一条；没勾过的不在点打印时弹窗打扰
  autoTopUpPrintAlert() {
    if (this._printAlertAlways === true) this.requestPrintAlertSubscribe(true);
  },
  requestPrintAlertSubscribe(silent) {
    if (this._authDenied || app.globalData.isAdmin !== true) return;
    if (!wx || typeof wx.requestSubscribeMessage !== 'function') {
      if (!silent && wx.showToast) wx.showToast({ title: '当前微信版本不支持订阅提醒', icon: 'none' });
      return;
    }
    const guideOrToast = (errCode, fallbackText) => {
      if (silent) { this.refreshPrintAlertSetting(); return; }
      this.refreshPrintAlertSetting(({ mainSwitch, itemStatus }) => {
        const blocked = mainSwitch === false || itemStatus === 'reject' || Number(errCode) === 20004;
        if (blocked && typeof wx.showModal === 'function' && typeof wx.openSetting === 'function') {
          wx.showModal({
            title: '微信通知已关闭',
            content: '你之前在微信里关掉了这项通知，所以点铃铛不会弹窗。点「去设置」打开通知后，再回来点一次铃铛就能开启。',
            confirmText: '去设置',
            cancelText: '暂不开启',
            success: m => {
              if (m && m.confirm) wx.openSetting({ complete: () => this.refreshPrintAlertSetting() });
            }
          });
          return;
        }
        if (wx.showToast) wx.showToast({ title: fallbackText, icon: 'none' });
      });
    };
    wx.requestSubscribeMessage({
      tmplIds: [PRINT_ALERT_TEMPLATE],
      success: res => {
        const status = res && res[PRINT_ALERT_TEMPLATE];
        const accepted = status === 'accept' || status === 'acceptWithAlert' || status === 'acceptWithAudio';
        if (accepted) {
          this.refreshPrintAlertSetting();
          this.recordPrintAlertCredit();
          return;
        }
        if (status === 'ban' || status === 'filter') {
          this.refreshPrintAlertSetting();
          if (!silent && wx.showToast) wx.showToast({ title: '通知模板暂不可用，请检查小程序后台设置', icon: 'none' });
          return;
        }
        guideOrToast(0, '没有开启提醒；需要时再点一次铃铛');
      },
      fail: err => {
        guideOrToast(err && err.errCode, '没有开启提醒，可以再点一次铃铛');
      }
    });
  },
  refreshPrintAlertSetting(onDone) {
    if (!wx || typeof wx.getSetting !== 'function') {
      if (typeof onDone === 'function') onDone({ mainSwitch: true, itemStatus: '' });
      return;
    }
    wx.getSetting({
      withSubscriptions: true,
      success: res => {
        const sub = (res && res.subscriptionsSetting) || {};
        const items = sub.itemSettings || {};
        const itemStatus = items[PRINT_ALERT_TEMPLATE] || '';
        const mainSwitch = sub.mainSwitch !== false;
        this._printAlertAlways = mainSwitch && ['accept', 'acceptWithAlert', 'acceptWithAudio'].includes(itemStatus);
        if (typeof onDone === 'function') onDone({ mainSwitch, itemStatus });
      },
      fail: () => {
        if (typeof onDone === 'function') onDone({ mainSwitch: true, itemStatus: '' });
      }
    });
  },
  recordPrintAlertCredit() {
    if (!wx || !wx.cloud || typeof wx.cloud.callFunction !== 'function') return Promise.resolve(null);
    return wx.cloud.callFunction({ name: 'updateOrder', data: { action: 'subscribePrintAlert', data: { accepted: true } } }).then(res => {
      const r = (res && res.result) || {};
      if (r.code === 0 && Number.isSafeInteger(r.alertCredits)) this.setData({ alertCredits: r.alertCredits });
      return r;
    }).catch(() => null);
  },

  openQuoteEditor(e) {
    const id = e.currentTarget.dataset.id;
    this._expandedEditors = { ...(this._expandedEditors || {}), [id]: true };
    this.setData({ orders: this.data.orders.map(o => o._id === id ? { ...o, showQuoteEditor: true } : o) });
  },

  discardQuoteDraft(e) {
    const id = e.currentTarget.dataset.id;
    wx.showModal({ title: '重新加载此订单', content: '放弃本单未发布的输入，加载服务端最新资料并重新核对？', success: res => {
      if (!res.confirm) return;
      if (this._dirtyOrders) delete this._dirtyOrders[id];
      if (this._expandedEditors) delete this._expandedEditors[id];
      this.setData({ [`reviewFlags.${id}`]: false });
      this.loadOrders();
    } });
  },

  loadMore() {
    if (!this.data.hasMore || this.data.loadingMore) return;
    if (!this.data.adminListExpanded) this.setData({ adminListExpanded: true });
    this.loadOrders(true);
  },

  toggleAdminListExpanded() {
    this.setData({ adminListExpanded: !this.data.adminListExpanded });
  },

  openAdminFilesSheet(e) {
    const id = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.id;
    const order = (this.data.orders || []).find(o => o && o._id === id);
    if (!order) return;
    this.setData({
      filesSheetOrder: {
        _id: order._id,
        orderIdShort: order.orderIdShort,
        customerName: order.customerName,
        files: order.files || []
      }
    });
  },

  closeAdminFilesSheet() {
    if (this.data.filesSheetOrder) this.setData({ filesSheetOrder: null });
  },

  noop() {},

  selectQuickFilter(e) {
    const index = Number(e.currentTarget.dataset.index);
    if (!Number.isInteger(index) || index < 0 || index >= this.data.filters.length) return;
    if (index === this.data.filterIndex && !this.data.orderIdSearch.trim()) return;
    this.onFilterChange({ detail: { value: index } });
  },

  onFilterChange(e) {
    if (Object.keys(this._dirtyOrders || {}).length) { wx.showToast({title:'请先处理或放弃改价草稿',icon:'none'});return; }
    Sync.stop(this);
    const filterIndex=Number(e.detail.value);
    this.setData({filterIndex,filter:this.data.filters[filterIndex],orders:[],nextCursor:null,reviewFlags:{},adminListExpanded:false});this._offset=0;this._pageDepth=1;
    Sync.start(this,()=>this.loadOrders(),{setTimeout,clearTimeout},()=>this._pollInterval());
  },
  inputOrderSearch(e) { this.setData({orderIdSearch:e.detail.value}); },
  searchOrder() {
    if (Object.keys(this._dirtyOrders || {}).length) { wx.showToast({title:'请先处理或放弃改价草稿',icon:'none'});return; }
    Sync.stop(this);this.setData({orders:[],nextCursor:null,adminListExpanded:false});this._offset=0;this._pageDepth=1;
    Sync.start(this,()=>this.loadOrders(),{setTimeout,clearTimeout},()=>this._pollInterval());
  },
  advanceStatus(e) {
    const order=this.data.orders.find(o=>o._id===e.currentTarget.dataset.id);
    if(!order || !order.canAdvance)return;
    this.openAction({currentTarget:{dataset:{id:order._id,action:'advanceStatus'}}});
    if(this.data.actionDraft && !this.data.actionDraft.pending)this.setData({actionDraft:{...this.data.actionDraft,fields:[{key:'nextStatus',label:'确认推进至 '+order.nextLabel,type:'text',value:order.next}]}});
  },

  previewFile(e) {
    if (this._authDenied || app.globalData.isAdmin !== true) return;
    const { fileid, name, orderid } = e.currentTarget.dataset;
    if (!fileid || !orderid) {
      wx.showToast({ title: '文件不存在', icon: 'none' });
      return;
    }
    this._adminFileCache = this._adminFileCache || {};
    const cacheKey = orderid + ':' + fileid;
    const cachedPath = this._adminFileCache[cacheKey];
    if (cachedPath) {
      wx.openDocument({
        filePath: cachedPath,
        showMenu: true,
        fail: () => {
          delete this._adminFileCache[cacheKey];
          this.previewFile(e);
        }
      });
      return;
    }

    wx.showLoading({ title: '加载中...' });
    wx.cloud.callFunction({
      name: 'updateOrder',
      data: { orderId: orderid, action: 'getOrderFileUrl', data: { fileID: fileid } }
    }).then(res => {
      const result = (res && res.result) || {};
      if (result.code !== 0 || !result.url) {
        throw new Error(result.message || '获取文件链接失败');
      }
      return new Promise((resolve, reject) => {
        wx.downloadFile({
          url: result.url,
          success: resolve,
          fail: reject
        });
      });
    }).then(res => {
      if (res.statusCode !== 200 || !res.tempFilePath) throw Error('文件下载未成功，请重试');
      this._adminFileCache[cacheKey] = res.tempFilePath;
      wx.hideLoading();
      wx.openDocument({
        filePath: res.tempFilePath,
        showMenu: true,
        fail: (err) => {
          console.error('打开文件失败:', err);
          wx.showToast({ title: '无法预览此文件', icon: 'none' });
        }
      });
    }).catch(err => {
      wx.hideLoading();
      console.error('下载文件失败:', err);
      wx.showToast({ title: (err && err.errMsg) || (err && err.message) || '下载失败', icon: 'none' });
    });
  },

  toggleOrder(e) {
    const id=e.currentTarget.dataset.id;
    this.setData({ [`expandedOrders.${id}`]: !this.data.expandedOrders[id] });
  },

  fileSpecTags(file) {
    try {
      const s = Quote.summarizeFile(file);
      const isColor = !!(file.color || file.colorPages);
      const colorTag = file.color ? '彩印' : (file.colorPages ? '部分彩印' : '黑白');
      const sideTag = !file.doubleSided ? '单面' : (file.singleSidedPages ? '部分单面' : '双面');
      const pagesTag = s.selectedPages !== null
        ? (file.printRange && s.totalPages && s.selectedPages !== s.totalPages
          ? `印 ${s.selectedPages}/${s.totalPages} 页`
          : `${s.selectedPages} 页`)
        : (s.totalPages ? `${s.totalPages} 页` : '页数待核');
      const copiesTag = `${s.copies} 份`;
      const sheetsTag = s.totalSheets !== null ? `${s.totalSheets} 张纸` : '';
      return { isColor, colorTag, sideTag, pagesTag, copiesTag, sheetsTag, _selPages: s.selectedPages, _copies: s.copies || 1, _totalSheets: s.totalSheets };
    } catch (e) {
      return { isColor: !!file.color, colorTag: file.color ? '彩印' : '黑白', sideTag: !file.doubleSided ? '单面' : (file.singleSidedPages ? '部分单面' : '双面'), pagesTag: '页数待核', copiesTag: `${file.copies || 1} 份`, sheetsTag: '', _selPages: null, _copies: Number(file.copies) || 1, _totalSheets: null };
    }
  },

  orderPrintSummary(files) {
    if (!Array.isArray(files) || !files.length) return '';
    let pages = 0, sheets = 0, pagesKnown = true, sheetsKnown = true;
    let hasColor = false, hasBw = false;
    for (const f of files) {
      if (f.isColor) hasColor = true;
      else hasBw = true;
      if (f._selPages !== null && f._selPages !== undefined) pages += f._selPages * (f._copies || 1);
      else pagesKnown = false;
      if (f._totalSheets !== null && f._totalSheets !== undefined) sheets += f._totalSheets;
      else sheetsKnown = false;
    }
    const colorStr = hasColor && hasBw ? '黑白+彩印' : hasColor ? '彩印' : '黑白';
    const parts = [`${files.length} 份文件`];
    if (pagesKnown && pages > 0) parts.push(`共 ${pages} 页`);
    if (sheetsKnown && sheets > 0) parts.push(`${sheets} 张纸`);
    parts.push(colorStr);
    return parts.join(' · ');
  },

  fileBriefSpec(file) {
    try {
      const s = Quote.summarizeFile(file);
      const color = file.color ? '彩印' : (file.colorPages ? '部分彩印' : '黑白');
      const sideText = PagePicker.sideLabelOfFile(file);
      const side = !file.doubleSided || !file.singleSidedPages ? sideText : ` · ${sideText}`;
      const pagesPart = s.selectedPages !== null
        ? (file.printRange && s.totalPages && s.selectedPages !== s.totalPages
          ? `印 ${s.selectedPages} 页（共 ${s.totalPages} 页）`
          : `${s.totalPages} 页`)
        : (s.totalPages ? `${s.totalPages} 页` : '页数待核');
      const sheetsPart = s.totalSheets === null ? '' : ` · ${s.totalSheets} 张`;
      return `${pagesPart} · ${color}${side} · ${s.copies} 份${sheetsPart}`;
    } catch (e) {
      return '规格待核查';
    }
  },

  fileSpecification(file) {
    try {
      const s=Quote.summarizeFile(file);
      const source=s.pageCountSource==='metadata' ? `文件记录 ${s.totalPages} 页，请核对打印效果` :
        s.pageCountVerified ? `已识别 ${s.totalPages} 页` : '页数来源未记录，请核对';
      return `${source} · ${file.printRange || '全部页'} · ${file.color?'彩色':file.colorPages?'彩色第 '+file.colorPages+' 页':'黑白'} · ${PagePicker.sideLabelOfFile(file)} · ${s.copies} 份 · ${s.totalSheets===null?'张数待核实':s.totalSheets+' 张纸'}`;
    } catch(e) { return '规格待核查：'+e.message; }
  },

  _quotePayload(order, reviewed) {
    const payload = { expectedQuoteVersion: order.quoteVersion === undefined ? 0 : order.quoteVersion, reviewed,
      deliveryFeeMode: order.editDeliveryFeeMode, adjustment: order.editAdjustment,
      files: order.files.map(f => ({ id: f.id, pages: f.editPages, printRange: f.editRange,
        copies: f.editCopies, color: f.editColor, colorPages: f.editColor ? '' : (f.editColorPages === undefined ? (f.colorPages || '') : f.editColorPages), doubleSided: f.editDoubleSided,
        singleSidedPages: f.editDoubleSided === false ? '' : (f.editSingleSidedPages === undefined ? (f.singleSidedPages || '') : f.editSingleSidedPages) })) };
    if (order.editDeliveryFeeMode === 'manual') payload.deliveryFee = order.editDeliveryFee;
    return payload;
  },

  _withQuotePreview(order) {
    if (!Quote.canPrice(order)) return order;
    try {
      const preview = Quote.approve(order, this._quotePayload(order, true), 'preview', new Date());
      return { ...order, quotePreviewTotal: preview.totalPrice.toFixed(2), quoteError: '' };
    } catch (err) { return { ...order, quotePreviewTotal: '', quoteError: err.message }; }
  },

  _editQuote(orderId, edit) {
    this._dirtyOrders = this._dirtyOrders || {};
    this._dirtyOrders[orderId] = true;
    const orders = this.data.orders.map(order => order._id === orderId ? { ...this._withQuotePreview(edit(order)), quoteDirty: true } : order);
    this.setData({ orders, [`reviewFlags.${orderId}`]: false });
  },

  onQuoteFileInput(e) {
    const { orderid, fileid, field } = e.currentTarget.dataset;
    if (!['editPages', 'editRange', 'editCopies', 'editColor', 'editColorPages', 'editDoubleSided', 'editSingleSidedPages'].includes(field)) return;
    this._editQuote(orderid, order => ({ ...order, files: order.files.map(f => f.id === fileid ? { ...f, [field]: e.detail.value } : f) }));
  },

  onQuoteMoneyInput(e) {
    const { orderid, field } = e.currentTarget.dataset;
    if (!['editDeliveryFee', 'editAdjustment'].includes(field)) return;
    this._editQuote(orderid, order => ({ ...order, [field]: e.detail.value }));
  },

  onDeliveryFeeMode(e) {
    const { orderid } = e.currentTarget.dataset;
    this._editQuote(orderid, order => ({ ...order, editDeliveryFeeMode: e.detail.value ? 'manual' : 'auto' }));
  },

  onReviewChange(e) {
    this._dirtyOrders = this._dirtyOrders || {};
    this._dirtyOrders[e.currentTarget.dataset.orderid] = true;
    this.setData({ orders: this.data.orders.map(o=>o._id===e.currentTarget.dataset.orderid ? {...o,quoteDirty:true}:o), [`reviewFlags.${e.currentTarget.dataset.orderid}`]: (e.detail.value || []).includes('reviewed') });
  },

  async recalcPrice(e) {
    const orderId = e.currentTarget.dataset.id;
    const order = this.data.orders.find(o => o._id === orderId);
    if (order && order.remoteConflict) { wx.showToast({ title: '远端资料已变化，请重新加载核对', icon: 'none' }); return; }
    if (!order || !this.data.reviewFlags[orderId]) {
      wx.showToast({ title: '请先核对材料并勾选确认', icon: 'none' }); return;
    }
    if (order.quoteError) { wx.showToast({ title: order.quoteError, icon: 'none' }); return; }
    if (Quote.isApproved(order)) {
      const confirm = await new Promise(resolve => wx.showModal({ title: '重新发布报价',
        content: '顾客可能已按原报价转账，请先核对微信流水。确认发布新版本？', success: resolve, fail: () => resolve({ confirm: false }) }));
      if (!confirm.confirm) return;
    }
    const saved=wx.getStorageSync('milo_pending_action_v1_'+app.globalData.openid);
    if(saved) { this.setData({actionDraft:saved});return; }
    this.setData({actionDraft:{...Actions.draft(order,'recalcPrice',true),extraPayload:this._quotePayload(order,true)}});
    await this.submitAction();
  },

  async onPullDownRefresh() {
    try { if (this.data.isAdmin) await this.loadOrders(); }
    finally { wx.stopPullDownRefresh(); }
  },

  onReachBottom() {
    this.loadMore();
  }
});

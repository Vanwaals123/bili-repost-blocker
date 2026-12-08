// ==UserScript==
// @name         B站搬运号自动屏蔽
// @namespace    https://github.com/Vanwaals123/bili-repost-blocker
// @version      1.2.0
// @description  自动识别并屏蔽专门搬运抖音/快手/小红书/知乎/贴吧内容的 UP 主；支持导出名单给 BiliPai 使用
// @author       Vanwaals123
// @homepageURL  https://github.com/Vanwaals123/bili-repost-blocker
// @supportURL   https://github.com/Vanwaals123/bili-repost-blocker/issues
// @downloadURL  https://raw.githubusercontent.com/Vanwaals123/bili-repost-blocker/main/web/bili-repost-blocker.user.js
// @updateURL    https://raw.githubusercontent.com/Vanwaals123/bili-repost-blocker/main/web/bili-repost-blocker.user.js
// @icon         https://www.bilibili.com/favicon.ico
// @match        *://www.bilibili.com/*
// @match        *://bilibili.com/*
// @match        *://space.bilibili.com/*
// @match        *://search.bilibili.com/*
// @match        *://t.bilibili.com/*
// @grant        none
// @run-at       document-start
// @noframes
// ==/UserScript==

/* global analyzeVideo, analyzeProfile, decide, normalizeVideo, clockToSec, stripHtml, mergeSettings, DEFAULT_SETTINGS */

(function () {
  'use strict';

  /* ================================================================== *
   * 0. 识别引擎（构建时由 shared/detector.mjs 内联，勿在此手改）
   * ================================================================== */
  /*__DETECTOR__*/

  /* ================================================================== *
   * 1. 常量
   * ================================================================== */

  const LS_KEY = 'brb:v1';
  const VERSION = '1.2.0';
  const OWN = 'brb';

  /* 早期标记：document-start 一进来就写，用来判断脚本到底有没有被注入。
     如果控制台里 __BRB__ 是 undefined，说明脚本压根没运行（多半是管理器权限或
     URL 匹配问题），而不是识别逻辑出错。 */
  try {
    window.__BRB__ = Object.assign(window.__BRB__ || {}, {
      version: VERSION,
      injectedAt: Date.now(),
      href: location.href,
    });
    console.log('[BRB] 脚本已注入', location.href);
  } catch (e) {
    /* 页面可能冻结了 window，忽略 */
  }

  /** B 站 2023 后的统一卡片容器；找不到时退化为不隐藏（宁可漏，不可误伤整页布局） */
  const CARD_SELECTORS = [
    '.bili-video-card',
    '.feed-card',
    '.bili-feed-card',
    '.video-card',
    '.small-item',
    '.video-page-card-small',
  ];
  const CARD_SEL = CARD_SELECTORS.join(',');

  const DEFAULT_STATE = {
    version: VERSION,
    settings: {
      enabled: true,
      autoBlock: false, // 是否自动调用官方拉黑接口（默认关闭，只做本地隐藏）
      mode: 'hide', // hide | blur | off
      hideReview: false, // 是否连"待确认"一起隐藏
      maxInfoPerRound: 12, // 每分钟最多补全几个 UP 的资料（时间窗限流）
      ...DEFAULT_SETTINGS,
    },
    profiles: {},
    blockedByMe: [], // 本插件拉黑的 mid，用于"撤销"
    log: [],
    stats: { hidden: 0 },
  };

  /* ================================================================== *
   * 2. 存储
   * ================================================================== */

  let state = null;
  let saveTimer = null;

  function loadState() {
    let raw = null;
    try {
      raw = localStorage.getItem(LS_KEY);
    } catch (e) {
      /* 隐私模式 */
    }
    let loaded = {};
    if (raw) {
      try {
        loaded = JSON.parse(raw) || {};
      } catch (e) {
        loaded = {};
      }
    }
    const s = {
      ...DEFAULT_STATE,
      ...loaded,
      settings: { ...DEFAULT_STATE.settings, ...(loaded.settings || {}) },
      stats: { ...DEFAULT_STATE.stats, ...(loaded.stats || {}) },
      profiles: loaded.profiles || {},
      blockedByMe: Array.isArray(loaded.blockedByMe) ? loaded.blockedByMe : [],
      log: Array.isArray(loaded.log) ? loaded.log : [],
    };
    // 阈值等设置归位到识别引擎
    s.settings.weights = { ...DEFAULT_SETTINGS.weights, ...(s.settings.weights || {}) };
    // 数组字段必须深拷贝，否则会写回 DEFAULT_SETTINGS 的单例
    s.settings.whitelistMids = [...(s.settings.whitelistMids || [])];
    s.settings.extraBlockKeywords = [...(s.settings.extraBlockKeywords || [])];
    s.settings.extraAllowKeywords = [...(s.settings.extraAllowKeywords || [])];
    return s;
  }

  function save() {
    if (!state) return;
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      try {
        // 画像数量封顶，避免 localStorage 无限膨胀
        const entries = Object.entries(state.profiles || {});
        if (entries.length > 2000) {
          entries.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
          state.profiles = Object.fromEntries(entries.slice(0, 2000));
        }
        if (state.log.length > 120) state.log = state.log.slice(0, 120);
        localStorage.setItem(LS_KEY, JSON.stringify(state));
      } catch (e) {
        // 配额溢出：丢掉最旧画像后重试一次
        try {
          const entries = Object.entries(state.profiles || {});
          entries.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
          state.profiles = Object.fromEntries(entries.slice(0, 500));
          localStorage.setItem(LS_KEY, JSON.stringify(state));
        } catch (_) {
          /* 放弃本次写入 */
        }
      }
    }, 800);
  }

  function log(msg) {
    if (!state) return;
    state.log.unshift({ t: Date.now(), m: String(msg) });
    if (state.log.length > 120) state.log.length = 120;
    save();
  }

  /* ================================================================== *
   * 3. 画像
   * ================================================================== */

  /** 派生集合，随 verdict 变化而重建 */
  let hiddenMids = new Set();
  let reviewMids = new Set();
  let setsDirty = true;

  function engineSettings() {
    return state.settings;
  }

  function refreshSets() {
    hiddenMids = new Set();
    reviewMids = new Set();
    const hideReview = state.settings.hideReview;
    for (const [midStr, p] of Object.entries(state.profiles)) {
      const mid = Number(midStr);
      if (p.verdict === 'block') hiddenMids.add(mid);
      else if (p.verdict === 'review') {
        reviewMids.add(mid);
        if (hideReview) hiddenMids.add(mid);
      }
    }
    setsDirty = false;
  }

  function newProfile(video) {
    return {
      mid: video.mid,
      name: video.ownerName || '',
      sign: video.ownerSign || '',
      videos: {},
      upStats: null,
      verdict: 'ignore',
      score: 0,
      note: '',
      firstSeen: Date.now(),
      updatedAt: Date.now(),
    };
  }

  /** 标题哈希（无 bvid 时当去重键） */
  function titleKey(title) {
    let h = 0;
    for (let i = 0; i < title.length; i++) h = (h * 31 + title.charCodeAt(i)) | 0;
    return 't:' + (h >>> 0).toString(36);
  }

  /**
   * 吸收一条视频到对应 UP 主画像，并重新裁决。
   * 同一 bvid/标题只分析一次，避免推荐流反复出现时虚增证据。
   */
  function ingest(raw, source) {
    if (!state || !state.settings.enabled) return null;
    const v = normalizeVideo(raw);
    if (!v.mid || !v.title) return null;

    let p = state.profiles[v.mid];
    if (!p) {
      p = state.profiles[v.mid] = newProfile(v);
    } else {
      if (v.ownerName) p.name = v.ownerName;
      if (v.ownerSign) p.sign = v.ownerSign;
    }

    const key = v.bvid || titleKey(v.title);
    if (p.videos[key]) return p;

    // 同一视频可能先被 DOM 采集（无 bvid）、后被接口采集（有 bvid），
    // 用标题做跨来源去重，避免同一条视频重复计分推高判定。
    const t80 = v.title.slice(0, 80);
    for (const k in p.videos) {
      if (p.videos[k] && p.videos[k].title === t80) return p;
    }

    let res;
    try {
      res = analyzeVideo(v, engineSettings());
    } catch (e) {
      return p;
    }

    p.videos[key] = {
      score: res.score,
      title: t80,
      hits: res.hits.map((h) => h.label),
      orig: res.hasOriginalDefense ? 1 : 0,
      at: Date.now(),
      src: source || 'net',
    };
    p.updatedAt = Date.now();

    reevaluate(p);
    return p;
  }

  function reevaluate(p) {
    if (!p) return;
    if (p.manualIgnore) {
      p.verdict = 'ignore';
      return;
    }
    let d;
    try {
      d = decide(p, engineSettings());
    } catch (e) {
      return;
    }
    const changed = p.verdict !== d.verdict;
    p.verdict = d.verdict;
    p.score = d.score;
    p.note = d.note;
    p.updatedAt = Date.now();

    if (changed) {
      setsDirty = true;
      if (d.verdict === 'block') {
        log(`判定为搬运号：${p.name || p.mid}（${d.score} 分）`);
        if (state.settings.autoBlock) enqueueBlock(p.mid);
      }
      scheduleApply();
    }

    // 每个号都补一次资料：账号结构异常（高产低粉）本身就是判断搬运的关键证据。
    // 只看视频内容的话，子休狐这种「单条视频毫无特征」的号会被一直放行。
    const needInfo =
      !p.upStats || !p.upStats.fetchedAt || Date.now() - p.upStats.fetchedAt > 7 * 864e5;
    if (needInfo) enqueueInfo(p.mid);

    // 样本不足但有疑点：主动拉一次投稿列表补齐。
    // 只看当前这一两条永远判不出来——首页不会连着推同一个 UP。
    const seen = Object.keys(p.videos).length;
    const peerMin = Number(state.settings.peerMinSamples || 6);
    if (d.verdict !== 'block' && seen < peerMin) {
      const st = d.stats || {};
      const anom = st.anomaly || [];
      const archive = Number((p.upStats && p.upStats.archive) || 0);
      const suspicious =
        (d.peerShapes || 0) >= 1 ||
        ((st.peerLeads || 0) >= 3 && (st.leadSpread || 0) >= 0.5) ||
        (anom.length > 0 && archive >= 100);
      if (suspicious) enqueueProbe(p.mid);
    }
  }

  /* ================================================================== *
   * 4. 网络拦截
   * ================================================================== */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const jitter = (a, b) => a + Math.random() * (b - a);

  function looksLikeFeed(text) {
    if (!text || text.length < 40) return false;
    // 粗筛：同时出现 bvid 与 owner，基本就是视频列表响应
    return text.indexOf('"bvid"') !== -1 && text.indexOf('"owner"') !== -1;
  }

  /** 递归收集视频节点（有界，防止超大响应卡死页面） */
  function collectVideos(node, acc, depth, budget) {
    if (!node || typeof node !== 'object' || depth > 8 || budget.n <= 0) return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) collectVideos(node[i], acc, depth + 1, budget);
      return;
    }
    if (node.bvid && (node.owner || (typeof node.title === 'string' && typeof node.duration !== 'undefined'))) {
      acc.push(node);
      budget.n--;
      return;
    }
    for (const k in node) {
      if (Object.prototype.hasOwnProperty.call(node, k)) {
        const v = node[k];
        if (v && typeof v === 'object') collectVideos(v, acc, depth + 1, budget);
      }
    }
  }

  function scanText(text, url) {
    if (!looksLikeFeed(text)) return;
    let data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      return;
    }
    const acc = [];
    try {
      collectVideos(data, acc, 0, { n: 400 });
    } catch (e) {
      return;
    }
    if (!acc.length) return;
    let n = 0;
    for (const node of acc) {
      if (ingest(node, 'net')) n++;
    }
    if (n) log(`从 ${shortUrl(url)} 读到 ${n} 条视频`);
    if (n) scheduleApply();
  }

  function shortUrl(u) {
    if (!u) return '接口';
    try {
      const p = new URL(u, location.href);
      return p.pathname.replace(/^\/x\//, '');
    } catch (e) {
      return String(u).slice(0, 40);
    }
  }

  function hookNetwork() {
    /* ---- fetch ---- */
    const rawFetch = window.fetch;
    if (typeof rawFetch === 'function') {
      window.fetch = function (input, init) {
        const p = rawFetch.apply(this, arguments);
        try {
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          p.then(
            (res) => {
              try {
                if (!res || !res.ok) return;
                const ct = res.headers.get('content-type') || '';
                if (!/json|text/.test(ct)) return;
                // clone 后异步读取，绝不阻塞或改写原响应
                res
                  .clone()
                  .text()
                  .then((t) => scanText(t, url))
                  .catch(() => {});
              } catch (e) {}
            },
            () => {}
          );
        } catch (e) {}
        return p;
      };
    }

    /* ---- XMLHttpRequest ---- */
    const XHR = window.XMLHttpRequest;
    if (XHR && XHR.prototype) {
      const rawOpen = XHR.prototype.open;
      const rawSend = XHR.prototype.send;
      XHR.prototype.open = function (method, url) {
        try {
          this.__brbUrl = url;
        } catch (e) {}
        return rawOpen.apply(this, arguments);
      };
      XHR.prototype.send = function () {
        try {
          this.addEventListener('load', () => {
            try {
              let text = null;
              const rt = this.responseType;
              if (rt === 'json') {
                text = JSON.stringify(this.response);
              } else if (rt === '' || rt === 'text') {
                text = this.responseText;
              }
              if (text) scanText(text, this.__brbUrl);
            } catch (e) {}
          });
        } catch (e) {}
        return rawSend.apply(this, arguments);
      };
    }
  }

  /* ================================================================== *
   * 5. UP 主资料补全（限速队列）
   * ================================================================== */

  const infoQueue = new Set();
  let infoRunning = false;
  let infoWindowAt = 0;
  let infoQuota = 0;

  /**
   * 资料补全走时间窗限流。
   * 旧实现用累加计数器且从不重置，跑满一次配额后整个页面生命周期都不再补资料，
   * 导致大量 UP 永远没有 upStats，账号结构异常这条判断线形同虚设。
   */
  function infoBudget() {
    const perMin = Number((state && state.settings.maxInfoPerRound) || 12);
    const now = Date.now();
    if (now - infoWindowAt > 60e3) {
      infoWindowAt = now;
      infoQuota = perMin;
    }
    return infoQuota;
  }

  function enqueueInfo(mid) {
    if (!mid || infoQueue.has(mid)) return;
    if (infoQueue.size > 500) return; // 队列兜底，防止长期挂机无限增长
    const p = state.profiles[mid];
    if (!p) return;
    // 七天内的资料不重复拉
    if (p.upStats && p.upStats.fetchedAt && Date.now() - p.upStats.fetchedAt < 7 * 864e5) return;
    infoQueue.add(mid);
    // 配额用完时先排队，交给定时器在下一个时间窗消化
    if (infoBudget() > 0) drainInfo();
  }

  async function fetchCard(mid) {
    try {
      const r = await fetch(
        `https://api.bilibili.com/x/web-interface/card?mid=${mid}&photo=false`,
        { credentials: 'include' }
      );
      const j = await r.json();
      if (!j || j.code !== 0 || !j.data) return null;
      const card = j.data.card || {};
      const lv = card.level_info || {};
      const off = card.official_verify || {};
      return {
        follower: Number(j.data.follower || card.fans || 0),
        archive: Number(j.data.archive_count || 0),
        level: Number(lv.current_level ?? -1),
        official: Number(off.type ?? -1) >= 0,
        sign: card.sign || '',
        fetchedAt: Date.now(),
      };
    } catch (e) {
      return null;
    }
  }

  async function drainInfo() {
    if (infoRunning || !state) return;
    infoRunning = true;
    try {
      while (infoQueue.size && infoBudget() > 0) {
        const mid = infoQueue.values().next().value;
        infoQueue.delete(mid);
        infoQuota--;
        const p = state.profiles[mid];
        if (!p) continue;
        await sleep(jitter(350, 900));
        const st = await fetchCard(mid);
        if (!st) continue;
        p.upStats = st;
        if (st.sign && !p.sign) p.sign = st.sign;
        // 签名是最强单信号，拿到后必须重判
        reevaluate(p);
      }
    } finally {
      infoRunning = false;
      save();
      scheduleApply();
    }
  }

  /* ================================================================== *
   * 5b. 投稿探针
   * 首页推荐一次只推同一个 UP 一两条，靠自然累积永远凑不够样本。
   * 对「已有疑点但样本不足」的号主动拉一次投稿列表，补够证据再判。
   * ================================================================== */

  const probeQueue = new Set();
  let probeRunning = false;
  let probeWindowAt = 0;
  let probeQuota = 0;

  function probeBudget() {
    const perMin = Number((state && state.settings.maxProbePerMinute) || 4);
    const now = Date.now();
    if (now - probeWindowAt > 60e3) {
      probeWindowAt = now;
      probeQuota = perMin;
    }
    return probeQuota;
  }

  function enqueueProbe(mid) {
    if (!mid || !state || state.settings.autoProbe === false) return;
    if (probeQueue.has(mid)) return;
    const p = state.profiles[mid];
    if (!p) return;
    const gap = Number(state.settings.probeRepeatMs || 6 * 36e5);
    if (p.probedAt && Date.now() - p.probedAt < gap) return;
    if (probeQueue.size > 300) return;
    probeQueue.add(mid);
    if (probeBudget() > 0) drainProbe();
  }

  /** 拉某个 UP 的投稿列表（免 WBI，返回 vlist） */
  async function fetchArchive(mid, ps) {
    try {
      const r = await fetch(
        `https://api.bilibili.com/x/space/arc/search?mid=${mid}&ps=${ps}&pn=1&order=pubdate`,
        { credentials: 'include' }
      );
      const j = await r.json();
      if (!j || j.code !== 0 || !j.data || !j.data.list) return null;
      const vlist = j.data.list.vlist;
      return Array.isArray(vlist) ? vlist : null;
    } catch (e) {
      return null;
    }
  }

  async function drainProbe() {
    if (probeRunning || !state) return;
    probeRunning = true;
    try {
      while (probeQueue.size && probeBudget() > 0) {
        const mid = probeQueue.values().next().value;
        probeQueue.delete(mid);
        const p = state.profiles[mid];
        if (!p) continue;
        const gap = Number(state.settings.probeRepeatMs || 6 * 36e5);
        if (p.probedAt && Date.now() - p.probedAt < gap) continue;

        probeQuota--;
        p.probedAt = Date.now();
        await sleep(jitter(700, 1500));

        const list = await fetchArchive(mid, Number(state.settings.probeBatch || 50));
        if (!list || !list.length) {
          p.probeFail = (p.probeFail || 0) + 1;
          save();
          continue;
        }
        p.probeFail = 0;

        const before = Object.keys(p.videos).length;
        for (const it of list) {
          if (!it || !it.title) continue;
          ingest(
            {
              bvid: it.bvid,
              aid: it.aid,
              title: it.title,
              length: it.length, // 空间接口是 "01:45" 字符串，交给 clockToSec
              tname: it.tname || '',
              owner: { mid: p.mid, name: p.name },
              stat: { view: it.play },
            },
            'probe'
          );
        }
        const after = Object.keys(p.videos).length;
        p.probeCount = (p.probeCount || 0) + Math.max(0, after - before);
        reevaluate(p);
        save();
      }
    } finally {
      probeRunning = false;
      scheduleApply();
    }
  }

  /* ================================================================== *
   * 6. 官方拉黑（限速 + 熔断）
   * ================================================================== */

  const blockQueue = [];
  let blockRunning = false;
  let blockCooldownUntil = 0;

  function getCookie(name) {
    const m = document.cookie.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]*)'));
    return m ? decodeURIComponent(m[1]) : '';
  }

  async function apiSetRelation(mid, act) {
    const csrf = getCookie('bili_jct');
    if (!csrf) return { ok: false, code: -101, reason: '未登录（找不到 bili_jct）' };
    const body = new URLSearchParams({
      fid: String(mid),
      act: String(act), // 5=拉黑, 6=取消拉黑
      re_src: '14',
      csrf,
    });
    try {
      const r = await fetch('https://api.bilibili.com/x/relation/modify', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      });
      const j = await r.json();
      return { ok: j.code === 0, code: j.code, reason: j.message || '' };
    } catch (e) {
      return { ok: false, code: -1, reason: String(e && e.message) };
    }
  }

  function enqueueBlock(mid) {
    if (!mid || blockQueue.includes(mid)) return;
    if (state.blockedByMe.includes(mid)) return;
    blockQueue.push(mid);
    drainBlock();
  }

  async function drainBlock() {
    if (blockRunning || !state) return;
    blockRunning = true;
    try {
      while (blockQueue.length) {
        if (Date.now() < blockCooldownUntil) break;
        const mid = blockQueue.shift();
        const p = state.profiles[mid];
        const r = await apiSetRelation(mid, 5);

        if (r.ok || r.code === 22120) {
          if (!state.blockedByMe.includes(mid)) state.blockedByMe.push(mid);
          log(`已拉黑：${(p && p.name) || mid}`);
        } else if (r.code === 22008) {
          log('黑名单已满，停止自动拉黑');
          blockQueue.length = 0;
          break;
        } else if (r.code === -101) {
          log('未登录，无法调用官方拉黑接口');
          blockQueue.length = 0;
          break;
        } else if ([-352, -412, -799, -509].includes(r.code)) {
          blockCooldownUntil = Date.now() + 10 * 60 * 1000;
          log(`触发风控（${r.code}），暂停拉黑 10 分钟`);
          break;
        } else {
          log(`拉黑失败：${(p && p.name) || mid}（${r.code} ${r.reason}）`);
        }
        await sleep(jitter(1200, 2500));
      }
    } finally {
      blockRunning = false;
      save();
      scheduleApply();
    }
  }

  async function undoBlock(mid) {
    const r = await apiSetRelation(mid, 6);
    if (r.ok) {
      state.blockedByMe = state.blockedByMe.filter((m) => m !== mid);
      log(`已撤销拉黑：${(state.profiles[mid] && state.profiles[mid].name) || mid}`);
      save();
      renderPanel();
    } else {
      log(`撤销失败（${r.code}）`);
      renderPanel();
    }
  }

  /* ================================================================== *
   * 7. DOM 折叠与隐藏
   * ================================================================== */

  let applyTimer = null;
  function scheduleApply() {
    if (applyTimer) return;
    applyTimer = setTimeout(() => {
      applyTimer = null;
      applyHide();
      renderPanel();
    }, 260);
  }

  function readMidFromCard(card) {
    const a = card.querySelector('a[href*="space.bilibili.com/"]');
    if (!a) return 0;
    const href = a.getAttribute('href') || '';
    const m = href.match(/space\.bilibili\.com\/(\d+)/);
    return m ? Number(m[1]) : 0;
  }

  /** 从 DOM 卡片直接采集一条视频（不等接口，立即生效） */
  function extractDomCard(card) {
    const mid = readMidFromCard(card);
    if (!mid) return null;
    let title = '';
    const tEl =
      card.querySelector('.bili-video-card__info--tit') ||
      card.querySelector('h3') ||
      card.querySelector('[title]:not([title=""])');
    if (tEl) title = tEl.getAttribute('title') || tEl.textContent || '';
    let duration = 0;
    const dEl = card.querySelector('[class*="duration"]');
    if (dEl) duration = clockToSec(String(dEl.textContent || '').replace(/[^\d:]/g, ''));
    const upEl = card.querySelector('[class*="author"], [class*="up-name"], [class*="name"]');
    return {
      bvid: '',
      title: title.trim(),
      duration,
      owner: { mid, name: upEl ? String(upEl.textContent || '').trim() : '' },
    };
  }

  function hideCard(card, mode) {
    if (card.getAttribute('data-' + OWN) === mode) return;
    card.setAttribute('data-' + OWN, mode);
    if (mode === 'hide') {
      card.style.setProperty('display', 'none', 'important');
    } else if (mode === 'blur') {
      card.style.setProperty('filter', 'blur(16px)', 'important');
      card.style.setProperty('transition', 'filter .25s', 'important');
      card.title = '该 UP 主被判定为搬运号（点击取消模糊）';
      card.addEventListener(
        'click',
        (e) => {
          if (card.getAttribute('data-' + OWN) === 'blur') {
            e.preventDefault();
            e.stopPropagation();
            card.style.setProperty('filter', 'none', 'important');
            card.setAttribute('data-' + OWN, 'shown');
          }
        },
        true
      );
    }
    state.stats.hidden = (state.stats.hidden || 0) + 1;
  }

  function unhideAll() {
    document.querySelectorAll('[data-' + OWN + ']').forEach((el) => {
      el.style.removeProperty('display');
      el.style.removeProperty('filter');
      el.removeAttribute('data-' + OWN);
    });
  }

  function applyHide() {
    if (!state) return;
    if (!state.settings.enabled || state.settings.mode === 'off') {
      unhideAll();
      return;
    }
    if (setsDirty) refreshSets();

    const mode = state.settings.mode === 'blur' ? 'blur' : 'hide';
    const cards = document.querySelectorAll(CARD_SEL);
    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      let mid = card.__brbMid;
      if (mid === undefined) {
        mid = readMidFromCard(card);
        card.__brbMid = mid;
        // 顺带把卡片信息喂给识别引擎（网络层没覆盖到的页面靠这里兜底）
        if (mid) {
          const v = extractDomCard(card);
          if (v) ingest(v, 'dom');
        }
      }
      if (!mid) continue;
      const shouldHide = hiddenMids.has(mid);
      const cur = card.getAttribute('data-' + OWN);
      if (shouldHide && cur !== 'hide' && cur !== 'blur') {
        hideCard(card, mode);
      } else if (!shouldHide && cur && cur !== 'shown') {
        card.style.removeProperty('display');
        card.style.removeProperty('filter');
        card.removeAttribute('data-' + OWN);
      }
    }
  }

  /* ================================================================== *
   * 8. 面板 UI（Shadow DOM 隔离样式）
   * ================================================================== */

  let shadow = null;
  let panelOpen = false;

  const STYLE = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; }
    .ball {
      position: fixed; right: 18px; bottom: 88px; z-index: 2147483000;
      width: 42px; height: 42px; border-radius: 50%;
      background: #00a1d6; color: #fff; border: none; cursor: pointer;
      display: flex; align-items: center; justify-content: center;
      box-shadow: 0 4px 16px rgba(0,0,0,.25); font-size: 17px; font-weight: 700;
      opacity: .82; transition: opacity .2s, transform .2s;
    }
    .ball:hover { opacity: 1; transform: scale(1.06); }
    .ball .dot { position: absolute; right: -1px; top: -1px; width: 12px; height: 12px;
      border-radius: 50%; background: #ff5252; border: 2px solid #fff; display: none; }
    .panel {
      position: fixed; right: 18px; bottom: 140px; z-index: 2147483001;
      width: 420px; max-height: 72vh; background: #fff; color: #18191c;
      border-radius: 12px; box-shadow: 0 12px 42px rgba(0,0,0,.22);
      display: none; flex-direction: column; overflow: hidden;
      border: 1px solid rgba(0,0,0,.06);
    }
    .panel.open { display: flex; }
    header { padding: 12px 14px; background: #00a1d6; color: #fff; display: flex;
      align-items: center; justify-content: space-between; font-size: 14px; font-weight: 600; }
    header .x { cursor: pointer; font-size: 18px; line-height: 1; opacity: .85; }
    .stats { display: flex; gap: 6px; padding: 10px 14px; border-bottom: 1px solid #f1f2f3; }
    .stat { flex: 1; text-align: center; padding: 6px 4px; background: #f6f7f8; border-radius: 8px; }
    .stat b { display: block; font-size: 16px; color: #00a1d6; }
    .stat span { font-size: 11px; color: #6d757a; }
    .tabs { display: flex; border-bottom: 1px solid #f1f2f3; }
    .tab { flex: 1; padding: 9px 0; text-align: center; font-size: 13px; cursor: pointer; color: #6d757a; }
    .tab.on { color: #00a1d6; border-bottom: 2px solid #00a1d6; font-weight: 600; }
    .body { overflow-y: auto; flex: 1; min-height: 120px; }
    .row { display: flex; align-items: center; gap: 9px; padding: 9px 12px; border-bottom: 1px solid #f6f7f8; }
    .row:hover { background: #fafbfc; }
    .av { width: 34px; height: 34px; border-radius: 50%; object-fit: cover; background: #eee; flex: none; }
    .meta { flex: 1; min-width: 0; }
    .nm { font-size: 13px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .ev { font-size: 11px; color: #9499a0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .sc { font-size: 12px; color: #ff7a45; font-weight: 700; flex: none; }
    .acts { display: flex; gap: 4px; flex: none; }
    button.mini { border: 1px solid #d0d3d6; background: #fff; border-radius: 6px; padding: 3px 7px;
      font-size: 11px; cursor: pointer; color: #41464b; }
    button.mini:hover { background: #f1f2f3; }
    button.mini.danger { border-color: #ffb3b3; color: #e5484d; }
    button.mini.primary { background: #00a1d6; border-color: #00a1d6; color: #fff; }
    .empty { padding: 34px 16px; text-align: center; color: #9499a0; font-size: 12px; line-height: 1.8; }
    .foot { padding: 9px 12px; border-top: 1px solid #f1f2f3; display: flex; gap: 6px; flex-wrap: wrap; }
    .settings { padding: 12px 14px; font-size: 13px; }
    .srow { display: flex; align-items: center; justify-content: space-between; padding: 8px 0;
      border-bottom: 1px dashed #f1f2f3; }
    .srow label { color: #41464b; }
    .srow small { display: block; color: #9499a0; font-size: 11px; margin-top: 2px; }
    input[type=checkbox] { width: 34px; height: 19px; accent-color: #00a1d6; cursor: pointer; }
    select, input[type=number] { border: 1px solid #d0d3d6; border-radius: 6px; padding: 3px 6px; font-size: 12px; }
    .warn { margin: 10px 12px; padding: 8px 10px; background: #fff8e6; border: 1px solid #ffe3a3;
      border-radius: 8px; font-size: 11.5px; color: #8a6d1f; line-height: 1.6; }
    .logline { font-size: 11px; color: #6d757a; padding: 2px 0; }
  `;

  function h(tag, attrs, children) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const k in attrs) {
        if (k === 'class') el.className = attrs[k];
        else if (k === 'text') el.textContent = attrs[k];
        else el.setAttribute(k, attrs[k]);
      }
    }
    (children || []).forEach((c) => el.appendChild(c));
    return el;
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  let activeTab = 'review';

  function buildUI() {
    const host = document.createElement('div');
    host.id = OWN + '-host';
    (document.body || document.documentElement).appendChild(host);
    shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `<style>${STYLE}</style>
      <button class="ball" id="ball" title="B站搬运号屏蔽">搬<span class="dot" id="dot"></span></button>
      <div class="panel" id="panel"></div>`;

    shadow.getElementById('ball').addEventListener('click', () => {
      panelOpen = !panelOpen;
      shadow.getElementById('panel').classList.toggle('open', panelOpen);
      if (panelOpen) renderPanel();
    });
  }

  function statRow() {
    const profs = Object.values(state.profiles);
    const blocked = profs.filter((p) => p.verdict === 'block').length;
    const review = profs.filter((p) => p.verdict === 'review').length;
    const probed = profs.filter((p) => p.probedAt).length;
    return `<div class="stats">
      <div class="stat"><b>${profs.length}</b><span>已记录 UP</span></div>
      <div class="stat"><b>${probed}</b><span>已查投稿</span></div>
      <div class="stat"><b>${blocked}</b><span>已屏蔽</span></div>
      <div class="stat"><b>${review}</b><span>待确认</span></div>
    </div>`;
  }

  function rowHtml(mid, p, kind) {
    let d = { score: p.score || 0, reasons: [] };
    try {
      d = analyzeProfile(p, engineSettings());
    } catch (e) {}
    const ev =
      (d.reasons || [])
        .slice(0, 3)
        .map((r) => r.label)
        .join(' · ') || p.note || '证据不足';
    const avatar = `https://i0.hdslb.com/bfs/face/member/noface.jpg`;
    const btns =
      kind === 'review'
        ? `<button class="mini primary" data-act="block" data-mid="${mid}">拉黑</button>
           <button class="mini" data-act="ignore" data-mid="${mid}">忽略</button>
           <button class="mini" data-act="white" data-mid="${mid}">白名单</button>`
        : `<button class="mini danger" data-act="unblock" data-mid="${mid}">撤销</button>
           <button class="mini" data-act="white" data-mid="${mid}">白名单</button>`;
    return `<div class="row">
      <img class="av" src="${avatar}" alt="">
      <div class="meta">
        <div class="nm" title="${esc(p.name)}">${esc(p.name || mid)} <span style="color:#9499a0;font-weight:400">#${mid}</span></div>
        <div class="ev" title="${esc(ev)}">${esc(ev)}</div>
      </div>
      <div class="sc">${Math.round(d.score)}</div>
      <div class="acts">${btns}</div>
    </div>`;
  }

  function listHtml(kind) {
    const items = Object.entries(state.profiles)
      .filter(([, p]) => (kind === 'review' ? p.verdict === 'review' : p.verdict === 'block'))
      .sort((a, b) => (b[1].score || 0) - (a[1].score || 0))
      .slice(0, 60);
    if (!items.length) {
      return `<div class="empty">${
        kind === 'review'
          ? '暂无待确认的 UP 主<br>继续刷首页，系统会自动积累证据'
          : '还没有屏蔽任何 UP 主'
      }</div>`;
    }
    return items.map(([mid, p]) => rowHtml(Number(mid), p, kind)).join('');
  }

  function settingsHtml() {
    const s = state.settings;
    return `<div class="settings">
      <div class="srow"><label>启用屏蔽<small>总开关</small></label>
        <input type="checkbox" data-set="enabled" ${s.enabled ? 'checked' : ''}></div>
      <div class="srow"><label>自动调用官方拉黑<small>关闭时只在本地隐藏，不动你的 B 站黑名单</small></label>
        <input type="checkbox" data-set="autoBlock" ${s.autoBlock ? 'checked' : ''}></div>
      <div class="srow"><label>连"待确认"一起隐藏<small>更激进，误伤率略高</small></label>
        <input type="checkbox" data-set="hideReview" ${s.hideReview ? 'checked' : ''}></div>
      <div class="srow"><label>呈现方式</label>
        <select data-set="mode">
          <option value="hide" ${s.mode === 'hide' ? 'selected' : ''}>直接隐藏</option>
          <option value="blur" ${s.mode === 'blur' ? 'selected' : ''}>模糊遮罩</option>
          <option value="off" ${s.mode === 'off' ? 'selected' : ''}>只记录不隐藏</option>
        </select></div>
      <div class="srow"><label>拉黑阈值<small>分数≥该值才自动拉黑（默认 52）</small></label>
        <input type="number" min="20" max="95" step="1" data-set="blockThreshold" value="${s.blockThreshold}"></div>
      <div class="srow"><label>待确认阈值<small>（默认 34）</small></label>
        <input type="number" min="10" max="90" step="1" data-set="reviewThreshold" value="${s.reviewThreshold}"></div>
      <div class="srow"><label>每分钟补全资料数<small>越小越不容易触发风控</small></label>
        <input type="number" min="0" max="40" step="1" data-set="maxInfoPerRound" value="${s.maxInfoPerRound}"></div>
      <div class="srow"><label>主动查投稿列表<small>样本不足时去拉该 UP 的投稿，补齐证据再判定</small></label>
        <input type="checkbox" data-set="autoProbe" ${s.autoProbe !== false ? 'checked' : ''}></div>
      <div class="warn">判定只读取本机已加载的公开数据，不上传任何信息。默认不修改你的 B 站黑名单；开启"自动调用官方拉黑"后，才会对你判定为搬运号的 UP 执行拉黑（可在「已屏蔽」里撤销）。</div>
      <div style="margin-top:10px;font-size:11px;color:#9499a0;line-height:1.7">
        记录：${Object.keys(state.profiles).length} 个 UP / ${state.log.slice(0, 3).map((l) => esc(l.m)).join('；') || '暂无'}
      </div>
    </div>`;
  }

  function renderPanel() {
    if (!shadow || !panelOpen) return;
    const panel = shadow.getElementById('panel');
    if (!panel) return;
    const reviewCount = Object.values(state.profiles).filter((p) => p.verdict === 'review').length;
    const dot = shadow.getElementById('dot');
    if (dot) dot.style.display = reviewCount ? 'block' : 'none';

    panel.innerHTML = `
      <header><span>搬运号屏蔽 · v${VERSION}</span><span class="x" data-act="close">×</span></header>
      ${statRow()}
      <div class="tabs">
        <div class="tab ${activeTab === 'review' ? 'on' : ''}" data-tab="review">待确认</div>
        <div class="tab ${activeTab === 'block' ? 'on' : ''}" data-tab="block">已屏蔽</div>
        <div class="tab ${activeTab === 'set' ? 'on' : ''}" data-tab="set">设置</div>
      </div>
      <div class="body">${
        activeTab === 'set' ? settingsHtml() : listHtml(activeTab === 'block' ? 'block' : 'review')
      }</div>
      <div class="foot">
        <button class="mini" data-act="export">导出 JSON</button>
        <button class="mini" data-act="copymids">复制 mid 列表</button>
        <button class="mini" data-act="rescan">重新扫描</button>
        <button class="mini danger" data-act="undoall">撤销全部拉黑</button>
      </div>`;
  }

  function bindPanel() {
    if (!shadow) return;
    shadow.addEventListener('click', async (e) => {
      const tabEl = e.target.closest('[data-tab]');
      if (tabEl) {
        activeTab = tabEl.getAttribute('data-tab');
        renderPanel();
        return;
      }
      const el = e.target.closest('[data-act]');
      if (!el) return;
      const act = el.getAttribute('data-act');
      const mid = Number(el.getAttribute('data-mid') || 0);

      if (act === 'close') {
        panelOpen = false;
        shadow.getElementById('panel').classList.remove('open');
      } else if (act === 'block') {
        enqueueBlock(mid);
        el.textContent = '排队中';
      } else if (act === 'ignore') {
        if (state.profiles[mid]) {
          state.profiles[mid].manualIgnore = true;
          state.profiles[mid].verdict = 'ignore';
          setsDirty = true;
          save();
          scheduleApply();
        }
      } else if (act === 'white') {
        if (!state.settings.whitelistMids.includes(mid)) {
          state.settings.whitelistMids.push(mid);
        }
        if (state.profiles[mid]) {
          state.profiles[mid].verdict = 'ignore';
          state.profiles[mid].manualIgnore = true;
          setsDirty = true;
        }
        save();
        scheduleApply();
      } else if (act === 'unblock') {
        await undoBlock(mid);
      } else if (act === 'export') {
        exportJson();
      } else if (act === 'copymids') {
        copyMids();
      } else if (act === 'rescan') {
        document.querySelectorAll(CARD_SEL).forEach((c) => (c.__brbMid = undefined));
        infoWindowAt = 0; // 重置配额窗口，重新扫描时立刻补资料
        probeWindowAt = 0;
        applyHide();
        renderPanel();
      } else if (act === 'undoall') {
        if (confirm('撤销本插件拉黑的全部 UP 主？（只影响通过本插件拉黑的人）')) {
          for (const m of [...state.blockedByMe]) await undoBlock(m);
        }
      }
    });

    shadow.addEventListener('change', (e) => {
      const el = e.target.closest('[data-set]');
      if (!el) return;
      const key = el.getAttribute('data-set');
      let val;
      if (el.type === 'checkbox') val = el.checked;
      else if (el.type === 'number') val = Number(el.value);
      else val = el.value;
      state.settings[key] = val;
      if (key === 'blockThreshold' || key === 'reviewThreshold') {
        setsDirty = true;
        // 阈值变了要全体重判
        for (const p of Object.values(state.profiles)) reevaluate(p);
      }
      save();
      scheduleApply();
      renderPanel();
    });
  }

  /* ================================================================== *
   * 9. 导出
   * ================================================================== */

  function buildExport() {
    const blocked = [];
    const review = [];
    for (const [midStr, p] of Object.entries(state.profiles)) {
      if (p.verdict !== 'block' && p.verdict !== 'review') continue;
      let d = { score: 0, reasons: [] };
      try {
        d = analyzeProfile(p, engineSettings());
      } catch (e) {}
      const item = {
        mid: Number(midStr),
        name: p.name || '',
        score: Math.round(d.score || 0),
        verdict: p.verdict,
        videos: Object.values(p.videos || {}).length,
        reasons: (d.reasons || []).map((r) => r.label),
        signature: p.sign || '',
        stats: p.upStats
          ? { follower: p.upStats.follower, archive: p.upStats.archive, level: p.upStats.level }
          : null,
      };
      (p.verdict === 'block' ? blocked : review).push(item);
    }
    blocked.sort((a, b) => b.score - a.score);
    review.sort((a, b) => b.score - a.score);
    return {
      version: 1,
      generator: `brb-web/${VERSION}`,
      generatedAt: new Date().toISOString(),
      blocked,
      review,
      mids: blocked.map((x) => x.mid),
    };
  }

  function download(name, text) {
    const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(a.href);
      a.remove();
    }, 1000);
  }

  function exportJson() {
    const data = buildExport();
    download(`brb-export-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(data, null, 2));
    log(`已导出 ${data.mids.length} 个 mid`);
    renderPanel();
  }

  async function copyMids() {
    const data = buildExport();
    const text = data.mids.join(',');
    try {
      await navigator.clipboard.writeText(text);
      log(`已复制 ${data.mids.length} 个 mid`);
    } catch (e) {
      // 剪贴板不可用时退化为可复制文本框
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      log('已尝试复制 mid 列表');
    }
    renderPanel();
  }

  /* ================================================================== *
   * 10. 启动
   * ================================================================== */

  let observer = null;
  let booted = false;

  function boot() {
    if (booted) return;
    booted = true;

    state = loadState();
    if (setsDirty) refreshSets();
    buildUI();
    bindPanel();

    // 首屏卡片的兜底采集
    applyHide();

    // 推荐流会无限滚动，用 MutationObserver 兜住新卡片
    try {
      observer = new MutationObserver(() => scheduleApply());
      observer.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true,
      });
    } catch (e) {}

    // 定时兜底（SPA 路由切换、图片懒加载后重排）
    setInterval(() => {
      scheduleApply();
    }, 8000);

    // 配额每分钟重置，长时间挂页面时能持续补资料 / 查投稿
    setInterval(() => {
      drainInfo();
      drainProbe();
    }, 60000);

    // 启动后把已记录的历史 UP 重新过一遍：
    // 升级前存下的画像可能从没拉过资料，不重跑的话它们永远不会被判。
    setTimeout(() => {
      try {
        let n = 0;
        for (const p of Object.values(state.profiles || {})) {
          if (p.manualIgnore) continue;
          reevaluate(p);
          n++;
        }
        if (n) log(`已重新评估 ${n} 个历史 UP`);
      } catch (e) {}
    }, 3000);

    log('脚本已启动');
    window.__BRB__ = Object.assign(window.__BRB__ || {}, {
      version: VERSION,
      get state() {
        return state;
      },
      buildExport,
      decide,
      analyzeProfile,
      analyzeVideo,
      ingest,
      applyHide,
      refreshSets,
    });
  }

  hookNetwork();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
    // 兜底：个别环境下 DOMContentLoaded 不会触发（页面提前关闭文档、被 BFCache 恢复等）
    setTimeout(boot, 5000);
  } else {
    boot();
  }
})();

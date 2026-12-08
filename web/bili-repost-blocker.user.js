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

// 本文件由 tools/build.mjs 自动生成，请勿直接编辑。
// 源文件：shared/detector.mjs + web/app.js
// 构建时间：2026-12-08T07:40:32.258Z


/* global analyzeVideo, analyzeProfile, decide, normalizeVideo, clockToSec, stripHtml, mergeSettings, DEFAULT_SETTINGS */

(function () {
  'use strict';

  /* ================================================================== *
   * 0. 识别引擎（构建时由 shared/detector.mjs 内联，勿在此手改）
   * ================================================================== */
  /**
 * 搬运号识别引擎（纯函数，无 DOM / 无网络 / 可单测）
 * ====================================================
 * 被两端共用：
 *   1. web/bili-repost-blocker.user.js —— 油猴脚本运行时（由 tools/build.mjs 内联）
 *   2. bilipai/*.json                 —— 规则插件的"静态兜底词表"来源
 *   3. test/detector.test.mjs         —— 单元测试
 *
 * 设计原则
 * -------
 * 单条视频永远不足以定罪：一条标题带"抖音"的视频可能是教程、研究、混剪。
 * 所以本引擎分两层：
 *   视频层 analyzeVideo()   → 这条视频像不像搬运（0~100）
 *   UP 主层 analyzeProfile() → 这个号是不是"专门搬运"（0~100）
 * UP 主层必须通过 hardGate（至少 2 条命中视频，或 1 条命中 + 签名/账号结构异常），
 * 单视频 + 无其他证据一律不判，这是防误杀的第一道闸。
 */

/* ------------------------------------------------------------------ *
 * 0. 工具
 * ------------------------------------------------------------------ */

/** 去掉 B 站返回标题里的高亮标签（搜索页会带 <em class="keyword">） */
function stripHtml(s) {
  if (typeof s !== 'string') return '';
  return s
    .replace(/<[^>]*>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'")
    .trim();
}

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

/* ------------------------------------------------------------------ *
 * 1. 信号词库
 * ------------------------------------------------------------------ *
 * 每条信号 = { id, w, re, label }
 *   w 为权重，label 用于向用户解释"为什么判它是搬运"。
 * 权重经过刻意分级：平台来源标记（抖音号/小红书号）远强于裸平台词。
 */

/** 平台"来源硬标记"：几乎只出现在搬运标题里 */
const RE_STRONG_PLATFORM = [
  /(?:抖音|快手|小红书|知乎|贴吧|微博|皮皮虾|视频号)\s*(?:号|账号|帐号|ID|id|@)\s*[:：]?/,
  /(?:^|[\s【\[\(])(?:dy|DY|xhs|XHS|zhihu|Zhihu)\s*(?:号|@|[:：])/,
  /@(?:抖音|快手|小红书|知乎|贴吧)/,
];

/** 平台"内容标记"：平台名 + 搬运/精编/热榜语境 */
const RE_MEDIUM_PLATFORM = [
  /(?:抖音|快手|小红书|知乎|贴吧|微博|皮皮虾)\s*(?:搬运|合集|精编|精选|热榜|热门|神评|热评|热帖|高赞|评论|网友)/,
  /(?:抖音|快手|小红书|知乎|贴吧)\s*(?:上|里|的)/,
];

/** 裸平台词：可能只是内容主题（"抖音运营教程"），权重最低 */
const RE_WEAK_PLATFORM = [/(?:抖音|快手|小红书|知乎|贴吧|微博|皮皮虾|视频号)/];

/**
 * 搬运语境词：与平台词"共现"时，说明标题在讲"来自某平台的内容"而非"讲某平台"。
 * 例如「抖音搞笑合集」= 平台词 + 语境词 → 中强；「抖音运营教程」只有平台词 → 弱。
 */
const RE_REPOST_CONTEXT = [
  /搬运|合集|合辑|精编|精选|集锦|盘点|大赏/,
  /热评|神评|神回复|神评论|高赞|热帖|神帖|神贴/,
  /网友|评论区|吧友|楼主|弹幕|评论/,
  /热榜|热门|热搜|段子|沙雕|整活/,
];

/** 免责声明：搬运号的标志性自我暴露 */
const RE_DISCLAIMER = [
  /侵删/,
  /如有侵权|侵权联?系?删|若侵|联系删除|私信删|删前告?知/,
  /非原创|未?经授权|无授权/,
  /搬运(?:声明)?/,
  /素材来源|视频来源|来源[:：]\s*网络|来自网络|网络素材|素材自网络/,
  /cr[.:：]\s*|Cr[.:：]\s*|\bcr\./,
  /转自|转载自|转帖|转贴/,
];

/** 评论区搬运形态 */
const RE_COMMENT_FORM = [
  /评论区/,
  /热评|神评|神回复|神评论|高赞评论|精选评论|评论精选/,
  /网友(?:评论|都说|热评|:：|说)/,
  /评论(?:截图|合集|区的大佬|区有多|区笑死)/,
  /弹幕(?:精选|截图|合集|有多)/,
];

/** 贴吧/知乎/小红书"帖子"搬运形态 */
const RE_POST_FORM = [
  /高赞|神帖|神贴|热帖/,
  /吧友|楼主|贴吧|知乎(?:回答|答主|问题|上)/,
  /小红书(?:笔记|博主|帖子|上)/,
  /帖子|热榜|热搜话题/,
  /(?:一篇|这条|某个)(?:回答|笔记|帖子|评论)/,
];

/** 合集/盘点形态：原创号也常用，权重低 */
const RE_COLLECTION_FORM = [/合集|精编|精选|盘点|合辑|大赏|系列|第[一二三四五六七八九十\d]+[弹集期]/];

/** 原创反证：命中则扣分，防止误杀手书/翻唱/自制区 UP */
const RE_ORIGINAL = [
  /原创|自制|原创曲|原创音乐|原创视频|原创动画|手书|原创手绘/,
  /已授权|正式授权|授权转载/,
  /翻唱|翻跳|演奏|手作|手工制作/,
  /拍摄|实拍|vlog|VLOG|开箱|测评|评测|教程/,
];

/** UP 主昵称特征：搬运号常见的命名套路 */
const RE_UP_NAME_NOISE = [
  /搬运|搬运工|剪辑搬运/,
  /精选|合集|合辑|集锦|盘点/,
  /搞笑|沙雕|整活|神回复|段子|搞笑视频/,
  /日常|推荐|故事会|小助手|bot|Bot|BOT|频道|录播|存档/,
];

/** UP 主签名里的免责声明：单信号里最强的一类 */
const RE_SIGNATURE = [
  /侵删/,
  /如有侵权|侵权删|联系删除|私信删/,
  /搬运|非原创|无授权|未授权/,
  /素材来源|视频来源|来源网络|网络素材|来自网络/,
  /(?:抖音|快手|小红书|知乎|贴吧)\s*(?:号|@|同步|同名)/,
];

/** 视频 tag 里的搬运标记 */
const RE_TAG = [
  /^(?:搬运|抖音|快手|小红书|知乎|贴吧|微博)$/,
  /(?:搞笑视频|整活|沙雕|神回复|评论区|段子)/,
];

/* ------------------------------------------------------------------ *
 * 2. 默认权重与阈值
 * ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ *
 * 2.5 「点评同行」维度（锐评区 / 吐槽区）
 * ------------------------------------------------------------------ *
 * 这类号的标题高度模式化：「<某个人的名字>，他/她<他身上发生的事>」。
 * 单看一条分辨不出，但一个 UP 的几十条视频分别讲几十个不同的人，
 * 就说明他在挨个点评别人——这是账号级结构证据，几乎不会误伤。
 *
 * 实测样本（子休狐，50 条）：标题 100% 是「专名，…」结构，
 * 逗号前专名去重后 48 个（重复率仅 4%），50% 逗号后紧跟「他/她」。
 */

/** 前缀不像主体名：书名号/引号/数字开头，或本身就是功能词 */
const RE_LEAD_BAD_START =
  /^[《「『（(【\[\d\s]|^(?:关于|聊聊|说说|谈谈|如何|怎样|为什么|什么|这[个些]|那[个些]|当|如果|假如|因为|所以|但是|不过|而且|然后|今天|昨天|最近|b站|B站|bilibili|抖音|快手|小红书|知乎|贴吧|微博)/;
/** 前缀是内容分类词而非某个人 */
const RE_LEAD_NEUTRAL = /(?:教程|测评|攻略|开箱|评测|盘点|合集|推荐|排行|对比|实录|记录|解说|攻略|实况)$/;
/** 逗号后紧跟第三人称（允许跨一个逗号，但不出分句太远） */
const RE_AFTER_LEAD_PERSON = /^[^。！？!?]{0,12}(?:他|她)/;
/** 逗号后出现人群指代（"全网都认识""网友怎么说"），常在后半句 */
const RE_AFTER_LEAD_CROWD = /^[^。！？!?]{0,40}(?:全网|网友|老粉|粉丝|大家|评论区|弹幕|万人)/;

/**
 * 取出标题「逗号前的主体名」。不像专名（比如"关于这个""游戏教程"）返回 null。
 * @param {string} title
 * @returns {string|null}
 */
function titleLeadOf(title) {
  const t = String(title || '').trim();
  const m = t.match(/^([^，,：:]{2,14})[，,：:]/);
  if (!m) return null;
  const lead = m[1].trim();
  if (!lead) return null;
  if (RE_LEAD_BAD_START.test(lead)) return null;
  if (RE_LEAD_NEUTRAL.test(lead)) return null;
  // 必须是专名形态：中文/字母/数字/间隔号，不含书名号和其它标点
  if (!/^[\u4e00-\u9fa5A-Za-z0-9·_\-\s]{2,14}$/.test(lead)) return null;
  return lead;
}

/**
 * 单条视频是否是「讲某个人」的标题结构。
 * @returns {{lead:string, kind:'person'|'crowd'}|null}
 */
function peerShapeOf(title) {
  const t = String(title || '');
  const lead = titleLeadOf(t);
  if (!lead) return null;
  const rest = t.slice(t.indexOf(lead) + lead.length + 1);
  if (RE_AFTER_LEAD_PERSON.test(rest)) return { lead, kind: 'person' };
  if (RE_AFTER_LEAD_CROWD.test(rest)) return { lead, kind: 'crowd' };
  return null;
}

const DEFAULT_WEIGHTS = {
  strongPlatform: 34,
  mediumPlatform: 18,
  weakPlatform: 5,
  disclaimer: 28,
  commentForm: 24,
  postForm: 22,
  collectionForm: 12,
  originalDefense: -28,
  upNameNoise: 8,
  signature: 18,
  tagRepost: 14,
  desc: 16,
  durationTiny: 12, // <= 20s
  durationShort: 5, // <= 60s
  /** 单条视频是「某人，他/她…」结构（只给中等权重，靠账号级聚合定案） */
  peerShape: 20,
  /** 账号级：逐条点评不同对象 */
  peerCommentary: 34,
};

const DEFAULT_SETTINGS = {
  /** 视频级：达到此分视为"一条搬运证据" */
  videoHitThreshold: 35,
  /** UP 主级：达到此分自动拉黑 */
  blockThreshold: 52,
  /** UP 主级：达到此分进入"待确认" */
  reviewThreshold: 34,
  /** 粉丝数超过此值且已认证的 UP 不自动拉黑，只标记 */
  bigUpFollowerGuard: 500_000,
  /** 观察视频数少于该值时，不做自动判定（证据不足） */
  minSamples: 2,
  /** 是否启用「点评同行」识别（锐评区/吐槽区） */
  detectPeerCommentary: true,
  /** 识别到点评同行后是否直接判定屏蔽（关闭则只进待确认） */
  blockPeerCommentary: true,
  /** 点评同行判定所需最少样本数 */
  peerMinSamples: 6,
  /** 不同对象数 / 样本数 的最低比值 */
  peerLeadSpread: 0.6,
  /**
   * 首页推荐一次只给一个 UP 一两条视频，靠自然累积永远凑不够样本。
   * 打开后对「已有疑点但样本不足」的 UP 主动拉一次空间投稿列表补证据。
   */
  autoProbe: true,
  /** 每分钟最多拉几次投稿列表（防触发风控） */
  maxProbePerMinute: 4,
  /** 一次拉多少条投稿 */
  probeBatch: 50,
  /** 同一个 UP 多久之内不重复拉（毫秒） */
  probeRepeatMs: 6 * 3600e3,
  weights: { ...DEFAULT_WEIGHTS },
  /** 用户自定义追加 / 排除 */
  extraBlockKeywords: [],
  extraAllowKeywords: [],
  /** 白名单中不会拉黑 */
  whitelistMids: [],
};

/** 合并用户设置（浅合并 + weights 深合并） */
function mergeSettings(base = DEFAULT_SETTINGS, user = {}) {
  const out = { ...base, ...user };
  out.weights = { ...base.weights, ...(user.weights || {}) };
  out.whitelistMids = [...(base.whitelistMids || []), ...(user.whitelistMids || [])];
  out.extraBlockKeywords = [...(base.extraBlockKeywords || []), ...(user.extraBlockKeywords || [])];
  out.extraAllowKeywords = [...(base.extraAllowKeywords || []), ...(user.extraAllowKeywords || [])];
  return out;
}

/* ------------------------------------------------------------------ *
 * 3. 输入归一化
 * ------------------------------------------------------------------ *
 * 首页推荐 / 搜索 / 空间页 / 视频详情 的字段各不相同，先抹平。
 */

/**
 * @param {object} raw  B 站接口里任意一个视频节点
 * @returns {{bvid:string,aid:number,mid:number,title:string,durationSec:number,
 *            tname:string,tags:string[],desc:string,ownerName:string,ownerSign:string}}
 */
function normalizeVideo(raw = {}) {
  const owner = raw.owner || raw.up || {};
  const stat = raw.stat || {};
  const durationSec = Number(
    raw.duration ??
      raw.durationSec ??
      (typeof raw.length === 'string' ? clockToSec(raw.length) : 0)
  ) || 0;

  return {
    bvid: raw.bvid || raw.bv_id || '',
    aid: Number(raw.aid || raw.id || 0) || 0,
    mid: Number(owner.mid || raw.mid || raw.up_id || 0) || 0,
    title: stripHtml(raw.title || ''),
    durationSec,
    tname: raw.tname || (raw.tid_name ?? '') || '',
    tags: Array.isArray(raw.tags)
      ? raw.tags.map((t) => (typeof t === 'string' ? t : t?.tag_name || '')).filter(Boolean)
      : [],
    desc: stripHtml(raw.desc || raw.description || ''),
    ownerName: stripHtml(owner.name || raw.author || raw.up_name || ''),
    ownerSign: stripHtml(owner.sign || raw.sign || ''),
    stat: {
      view: Number(stat.view || raw.play || 0) || 0,
      like: Number(stat.like || 0) || 0,
      reply: Number(stat.reply || raw.video_review || 0) || 0,
    },
  };
}

/** "12:34" / "1:02:03" → 秒 */
function clockToSec(s) {
  const parts = String(s).split(':').map((x) => parseInt(x, 10) || 0);
  return parts.reduce((acc, v) => acc * 60 + v, 0);
}

/* ------------------------------------------------------------------ *
 * 4. 视频层判定
 * ------------------------------------------------------------------ */

/**
 * 用一组正则逐个测试文本，返回第一个命中片段（无命中返回 null）。
 * 注意：词库里的正则都不带 g 标志，因此无 lastIndex 状态问题。
 */
function firstMatch(text, patterns) {
  if (!text) return null;
  for (const re of patterns) {
    const m = re.exec(text);
    if (m) return m[0];
  }
  return null;
}

/** 统计一组正则在文本中的命中次数（用于"昵称多处含搬运特征"这类判断） */
function countMatches(text, patterns) {
  if (!text) return 0;
  let n = 0;
  for (const re of patterns) if (re.test(text)) n += 1;
  return n;
}

/**
 * 对单条视频打分。
 * @param {object} video     normalizeVideo() 的输出
 * @param {object} [settings]
 * @returns {{score:number, hits:Array<{id:string,label:string,weight:number,evidence:string}>, negatives:Array}}
 */
function analyzeVideo(video, settings = DEFAULT_SETTINGS) {
  const w = settings.weights || DEFAULT_WEIGHTS;
  const v = normalizeVideo(video);
  const hits = [];
  const negatives = [];
  const add = (id, label, weight, evidence) => {
    if (weight) hits.push({ id, label, weight, evidence });
  };

  const title = v.title;
  const desc = v.desc;
  const upName = v.ownerName;
  const upSign = v.ownerSign;

  /* ---- 平台来源标记（分三级） ---- */
  const sStrong = firstMatch(title, RE_STRONG_PLATFORM);
  if (sStrong) add('platform.strong', '平台来源硬标记', w.strongPlatform, sStrong);

  const sMedium = firstMatch(title, RE_MEDIUM_PLATFORM);
  if (sMedium) add('platform.medium', '平台名+搬运语境', w.mediumPlatform, sMedium);

  if (!sStrong && !sMedium) {
    // 平台词与搬运语境词在同一标题中共现，也构成中等证据（如「抖音搞笑合集」）
    const ctx = firstMatch(title, RE_REPOST_CONTEXT);
    const plat = firstMatch(title, RE_WEAK_PLATFORM);
    if (ctx && plat) {
      add('platform.cooccur', '平台名与搬运语境共现', w.mediumPlatform, `${plat}…${ctx}`);
    } else if (plat) {
      add('platform.weak', '标题提及平台名', w.weakPlatform, plat);
    }
  }

  /* ---- 免责声明 ---- */
  const sDisc = firstMatch(title, RE_DISCLAIMER) || firstMatch(desc, RE_DISCLAIMER);
  if (sDisc) add('disclaimer', '含搬运免责声明', w.disclaimer, sDisc);

  /* ---- 形态词 ---- */
  const sComment = firstMatch(title, RE_COMMENT_FORM);
  if (sComment) add('form.comment', '评论区/热评形态', w.commentForm, sComment);

  const sPost = firstMatch(title, RE_POST_FORM);
  if (sPost) add('form.post', '帖子/回答搬运形态', w.postForm, sPost);

  const sColl = firstMatch(title, RE_COLLECTION_FORM);
  if (sColl) add('form.collection', '合集/盘点形态', w.collectionForm, sColl);

  /* ---- UP 主名 / 签名 ---- */
  const sName = firstMatch(upName, RE_UP_NAME_NOISE);
  if (sName) add('up.name', 'UP主昵称含搬运特征', w.upNameNoise, sName);

  const sSign = firstMatch(upSign, RE_SIGNATURE);
  if (sSign) add('up.signature', 'UP主签名自述搬运', w.signature, sSign);

  /* ---- tag ---- */
  const tagHit = v.tags.find((t) => RE_TAG.some((r) => r.test(t)));
  if (tagHit) add('tag', '视频标签含搬运标记', w.tagRepost, tagHit);

  /* ---- 点评同行（单条证据，需账号级聚合才定案） ---- */
  const peerShape = peerShapeOf(title);
  if (peerShape) {
    add(
      'peer.shape',
      '标题为「某人，他/她…」人物评述结构',
      w.peerShape,
      `${peerShape.lead} → ${peerShape.kind === 'person' ? '他/她' : '人群指代'}`
    );
  }

  /* ---- 时长 ---- */
  if (v.durationSec > 0 && v.durationSec <= 20) {
    add('duration.tiny', '超短时长（≤20s）', w.durationTiny, `${v.durationSec}s`);
  } else if (v.durationSec > 0 && v.durationSec <= 60) {
    add('duration.short', '短视频（≤60s）', w.durationShort, `${v.durationSec}s`);
  }

  /* ---- 原创反证 ---- */
  const sOri =
    firstMatch(title, RE_ORIGINAL) || firstMatch(desc, RE_ORIGINAL) || firstMatch(upSign, [/原创|自制/]);
  if (sOri) {
    negatives.push({ id: 'original', label: '含原创声明', weight: w.originalDefense, evidence: sOri });
  }

  /* ---- 用户自定义词 ---- */
  const extra = (settings.extraBlockKeywords || []).find(
    (k) => k && (title.includes(k) || desc.includes(k) || upSign.includes(k))
  );
  if (extra) add('user.keyword', '命中自定义关键词', w.mediumPlatform, extra);

  const allow = (settings.extraAllowKeywords || []).find(
    (k) => k && (title.includes(k) || upName.includes(k))
  );
  if (allow) {
    negatives.push({ id: 'user.allow', label: '命中自定义豁免词', weight: -60, evidence: allow });
  }

  let score = hits.reduce((a, h) => a + (h.weight || 0), 0);
  score += negatives.reduce((a, n) => a + n.weight, 0);

  const hasOriginalDefense = negatives.some((n) => n.id === 'original');

  return { score: clamp(Math.round(score), 0, 100), hits, negatives, hasOriginalDefense };
}

/* ------------------------------------------------------------------ *
 * 5. UP 主层判定
 * ------------------------------------------------------------------ *
 * profile 结构（由调用方维护）：
 * {
 *   mid, name, sign,
 *   videos: { [bvid]: { score, analyzedAt, title } },   // 已分析过的视频
 *   upStats: { follower, archive, level, official },     // 需要一次 acc/info 请求
 *   verdict: 'ignore'|'review'|'block',
 *   updatedAt
 * }
 */

/** 账号结构异常：投稿多但没人看，是搬运号最稳定的指纹 */
function accountAnomaly(upStats = {}) {
  const follower = Number(upStats.follower || 0) || 0;
  const archive = Number(upStats.archive || 0) || 0;
  const level = Number(upStats.level ?? -1);
  const reasons = [];

  if (archive >= 30 && follower > 0 && follower / archive < 120) {
    reasons.push({ id: 'anomaly.ratio', detail: `投稿 ${archive} 条，粉丝仅 ${follower}` });
  }
  if (archive >= 100 && follower < 3000) {
    reasons.push({ id: 'anomaly.bigarchive', detail: `投稿 ${archive} 条却仅 ${follower} 粉` });
  }
  if (level >= 0 && level <= 2 && archive >= 50) {
    reasons.push({ id: 'anomaly.lowlevel', detail: `等级 Lv${level}，投稿 ${archive} 条` });
  }
  return { hit: reasons.length > 0, score: reasons.length >= 2 ? 10 : 8, reasons };
}

/**
 * @param {object} profile
 * @param {object} [settings]
 * @returns {{score:number,density:number,hitVideos:number,seen:number,
 *            gate:boolean,gateReason:string,reasons:Array,stats:object}}
 */
function analyzeProfile(profile = {}, settings = DEFAULT_SETTINGS) {
  const w = settings.weights || DEFAULT_WEIGHTS;
  const videos = Object.entries(profile.videos || {});
  const seen = videos.length;
  const hitList = videos.filter(([, v]) => (v?.score || 0) >= settings.videoHitThreshold);
  const hitVideos = hitList.length;
  const density = seen > 0 ? hitVideos / seen : 0;

  const sigHit = !!firstMatch(profile.sign || '', RE_SIGNATURE);
  const anomaly = accountAnomaly(profile.upStats || {});
  const nameHits = countMatches(profile.name || '', RE_UP_NAME_NOISE);

  /* ---- 点评同行：标题前缀是不是在挨个换人 ---- */
  const leadSet = new Set();
  let peerShapes = 0;
  for (const [, v] of videos) {
    const t = (v && v.title) || '';
    const lead = titleLeadOf(t);
    if (lead) leadSet.add(lead);
    if (peerShapeOf(t)) peerShapes += 1;
  }
  const leadSpread = seen > 0 ? leadSet.size / seen : 0;
  const peerCommentary =
    settings.detectPeerCommentary !== false &&
    seen >= (settings.peerMinSamples || 6) &&
    leadSet.size >= 5 &&
    leadSpread >= (settings.peerLeadSpread || 0.6) &&
    peerShapes >= 2;

  /* ---- hardGate：证据不足不判 ---- */
  let gate = false;
  let gateReason = '';
  if (hitVideos >= 2) {
    gate = true;
    gateReason = `${hitVideos} 条视频被判为搬运`;
  } else if (hitVideos >= 1 && sigHit) {
    gate = true;
    gateReason = '签名自述搬运 + 1 条搬运视频';
  } else if (hitVideos >= 1 && anomaly.hit) {
    gate = true;
    gateReason = '账号结构异常 + 1 条搬运视频';
  } else if (hitVideos === 1 && seen >= 4 && density >= 0.5) {
    gate = true;
    gateReason = `4 条以上样本中半数以上为搬运`;
  } else if (peerCommentary) {
    gate = true;
    gateReason = `${seen} 条视频分别讲 ${leadSet.size} 个不同对象`;
  } else {
    gateReason = hitVideos === 0 ? '未发现搬运视频' : '证据不足（仅 1 条）';
  }

  /* ---- 计分 ---- */
  let score = 0;
  const reasons = [];

  const videoPart = Math.min(hitVideos, 6) * 10;
  score += videoPart;
  if (hitVideos) reasons.push({ id: 'video', label: `${hitVideos} 条搬运视频`, weight: videoPart });

  let densityPart = 0;
  if (density >= 0.8) densityPart = 26;
  else if (density >= 0.6) densityPart = 20;
  else if (density >= 0.4) densityPart = 12;
  else if (density >= 0.25) densityPart = 5;
  score += densityPart;
  if (densityPart) reasons.push({ id: 'density', label: `搬运密度 ${(density * 100).toFixed(0)}%`, weight: densityPart });

  if (peerCommentary) {
    score += w.peerCommentary;
    const picked = [...leadSet].slice(0, 6).join('、');
    reasons.push({
      id: 'peer',
      label: `${seen} 条视频讲了 ${leadSet.size} 个不同对象`,
      weight: w.peerCommentary,
      detail: leadSet.size > 6 ? `${picked} 等` : picked,
    });
  }

  if (sigHit) {
    score += w.signature;
    reasons.push({ id: 'signature', label: '签名含搬运/免责声明', weight: w.signature });
  }
  if (anomaly.hit) {
    score += anomaly.score;
    reasons.push({ id: 'anomaly', label: '账号结构异常', weight: anomaly.score, detail: anomaly.reasons.map((r) => r.detail).join('；') });
  }
  if (nameHits >= 2) {
    score += 5;
    reasons.push({ id: 'upname', label: '昵称多处含搬运特征', weight: 5 });
  }

  /* ---- 原创反证 ---- */
  // 网页端存储用的是 orig:1，兼容两种字段名
  const origCount = videos.filter(([, v]) => (v?.originalDefense ?? v?.orig ?? 0) > 0).length;
  if (origCount >= 2) {
    score -= 15;
    reasons.push({ id: 'original', label: `${origCount} 条视频含原创声明`, weight: -15 });
  }

  return {
    score: clamp(Math.round(score), 0, 100),
    density,
    hitVideos,
    seen,
    gate,
    gateReason,
    reasons,
    peerCommentary,
    peerLeads: leadSet.size,
    peerShapes,
    leadSpread,
    stats: { sigHit, anomaly: anomaly.reasons, nameHits, peerLeads: leadSet.size, leadSpread },
  };
}

/* ------------------------------------------------------------------ *
 * 6. 最终裁决
 * ------------------------------------------------------------------ */

/** 已认证 + 大粉丝量：搬运概率低，且误杀代价高 → 只标记不拉黑 */
function isProtectedBigUp(profile, settings) {
  const st = profile.upStats || {};
  const follower = Number(st.follower || 0);
  const official = !!(st.official || st.officialTitle || st.vipType);
  return official && follower >= settings.bigUpFollowerGuard;
}

/**
 * @returns {{verdict:'ignore'|'review'|'block', ...analyzeProfile 的返回, protected:boolean, note:string}}
 */
function decide(profile = {}, settings = DEFAULT_SETTINGS) {
  const analysis = analyzeProfile(profile, settings);
  const mid = Number(profile.mid || 0);

  if (mid && (settings.whitelistMids || []).includes(mid)) {
    return { ...analysis, verdict: 'ignore', protected: true, note: '在白名单中' };
  }

  if (!analysis.gate) {
    return { ...analysis, verdict: 'ignore', protected: false, note: analysis.gateReason };
  }

  // 点评同行：一个号几十条视频分别讲几十个不同的人，是结构证据而非模糊匹配。
  // 但纯看标题分不清「锐评 UP 主」和「影视解说」（后者也是一条讲一个角色），
  // 所以默认只进待确认；只有当账号本身还有产量/粉丝异常时才直接拉黑。
  if (
    analysis.peerCommentary &&
    settings.blockPeerCommentary !== false &&
    analysis.seen >= (settings.peerMinSamples || 6)
  ) {
    const strong =
      settings.blockPeerCommentary === 'always' || (analysis.stats.anomaly || []).length > 0;
    if (strong) {
      if (isProtectedBigUp(profile, settings)) {
        return { ...analysis, verdict: 'review', protected: true, note: '已认证大 UP，仅标记不自动拉黑' };
      }
      return { ...analysis, verdict: 'block', protected: false, note: '逐条点评不同对象（锐评/吐槽号）' };
    }
    return {
      ...analysis,
      verdict: 'review',
      protected: false,
      note: '标题逐条点评不同对象，疑似锐评/吐槽号，等待确认',
    };
  }

  if (analysis.score >= settings.blockThreshold) {
    if (isProtectedBigUp(profile, settings)) {
      return { ...analysis, verdict: 'review', protected: true, note: '已认证大 UP，仅标记不自动拉黑' };
    }
    return { ...analysis, verdict: 'block', protected: false, note: '高置信搬运号' };
  }

  if (analysis.score >= settings.reviewThreshold) {
    return { ...analysis, verdict: 'review', protected: false, note: '疑似搬运，待确认' };
  }

  return { ...analysis, verdict: 'ignore', protected: false, note: '分数未达阈值' };
}

/* ------------------------------------------------------------------ *
 * 7. 词库导出（供 BiliPai 静态规则与文档使用）
 * ------------------------------------------------------------------ */

const WORDLISTS = {
  platformTerms: ['抖音', '快手', '小红书', '知乎', '贴吧', '微博', '皮皮虾', '视频号'],
  disclaimerTerms: ['侵删', '如有侵权', '搬运', '非原创', '素材来源', '网络素材', '转自', '转载自'],
  commentFormTerms: ['评论区', '热评', '神评', '神回复', '网友评论', '评论截图', '弹幕精选'],
  postFormTerms: ['高赞', '神帖', '吧友', '楼主', '知乎回答', '小红书笔记', '帖子'],
  upNameTerms: ['搬运', '精选', '合集', '搞笑', '盘点', '录播'],
};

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

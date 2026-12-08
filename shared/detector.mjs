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
export function stripHtml(s) {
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

export const DEFAULT_WEIGHTS = {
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
};

export const DEFAULT_SETTINGS = {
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
  weights: { ...DEFAULT_WEIGHTS },
  /** 用户自定义追加 / 排除 */
  extraBlockKeywords: [],
  extraAllowKeywords: [],
  /** 白名单中不会拉黑 */
  whitelistMids: [],
};

/** 合并用户设置（浅合并 + weights 深合并） */
export function mergeSettings(base = DEFAULT_SETTINGS, user = {}) {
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
export function normalizeVideo(raw = {}) {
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
export function clockToSec(s) {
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
export function firstMatch(text, patterns) {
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
export function analyzeVideo(video, settings = DEFAULT_SETTINGS) {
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
export function accountAnomaly(upStats = {}) {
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
export function analyzeProfile(profile = {}, settings = DEFAULT_SETTINGS) {
  const w = settings.weights || DEFAULT_WEIGHTS;
  const videos = Object.entries(profile.videos || {});
  const seen = videos.length;
  const hitList = videos.filter(([, v]) => (v?.score || 0) >= settings.videoHitThreshold);
  const hitVideos = hitList.length;
  const density = seen > 0 ? hitVideos / seen : 0;

  const sigHit = !!firstMatch(profile.sign || '', RE_SIGNATURE);
  const anomaly = accountAnomaly(profile.upStats || {});
  const nameHits = countMatches(profile.name || '', RE_UP_NAME_NOISE);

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
  const origCount = videos.filter(([, v]) => (v?.originalDefense || 0) > 0).length;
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
    stats: { sigHit, anomaly: anomaly.reasons, nameHits },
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
export function decide(profile = {}, settings = DEFAULT_SETTINGS) {
  const analysis = analyzeProfile(profile, settings);
  const mid = Number(profile.mid || 0);

  if (mid && (settings.whitelistMids || []).includes(mid)) {
    return { ...analysis, verdict: 'ignore', protected: true, note: '在白名单中' };
  }

  if (!analysis.gate) {
    return { ...analysis, verdict: 'ignore', protected: false, note: analysis.gateReason };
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

export const WORDLISTS = {
  platformTerms: ['抖音', '快手', '小红书', '知乎', '贴吧', '微博', '皮皮虾', '视频号'],
  disclaimerTerms: ['侵删', '如有侵权', '搬运', '非原创', '素材来源', '网络素材', '转自', '转载自'],
  commentFormTerms: ['评论区', '热评', '神评', '神回复', '网友评论', '评论截图', '弹幕精选'],
  postFormTerms: ['高赞', '神帖', '吧友', '楼主', '知乎回答', '小红书笔记', '帖子'],
  upNameTerms: ['搬运', '精选', '合集', '搞笑', '盘点', '录播'],
};

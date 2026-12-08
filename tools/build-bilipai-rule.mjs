#!/usr/bin/env node
/**
 * 生成 BiliPai 可导入的规则插件
 *
 * BiliPai 的 JSON 规则插件（core/plugin/json/JsonRulePlugin.kt）只做"匹配 → 动作"，
 * 不能累积学习，因此它承担两件事：
 *   1. 特征兜底：不依赖任何名单，开箱即可挡住标题层面的明显搬运；
 *   2. 精确名单：由网页端识别出的 mid 列表编译成 owner.mid in [...] 规则。
 *
 * 用法：
 *   node tools/build-bilipai-rule.mjs
 *   node tools/build-bilipai-rule.mjs --export brb-export-2026-12-08.json
 *
 * 输出（bilipai/）：
 *   brb-feature-guard.bpx.json   默认档：强特征直接隐藏
 *   brb-feature-guard.json       同上，JsonRulePlugin 旧标准格式（含 type）
 *   brb-feature-watch.bpx.json   保守档：只打标签，不隐藏
 *   brb-feature-watch.json
 *   brb-mid-blocklist.bpx.json   精确名单（给了 --export 才生成）
 *   brb-mid-blocklist.json
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT_DIR = path.join(ROOT, 'bilipai');

const VERSION = '1.0.0';
const AUTHOR = {
  name: 'bili-repost-blocker',
  biliMid: '',
  github: '',
  bio: '识别并屏蔽搬运抖音/贴吧/小红书/知乎内容的 UP 主',
};

/* ------------------------------------------------------------------ *
 * 特征规则集
 * 字段白名单（RuleEngine 只认这些）：title / duration / duration / bvid /
 * tid / tname / owner.mid / owner.name / stat.*
 * 操作符：eq ne lt le gt ge contains startsWith endsWith regex in
 * 动作：hide highlight fold badge rewriteTitle
 * ------------------------------------------------------------------ */

/** 强特征：标题里直接出现搬运源头账号标识 */
const R_FEATURE_STRONG = [
  {
    id: 'src-account',
    why: '标题直接标出抖音账号/ID，几乎是搬运号的固定动作',
    condition: { field: 'title', op: 'regex', value: '抖音号|抖音ID|抖音账号|dy号|快手号' },
    action: 'hide',
  },
  {
    id: 'src-account-at',
    why: '标题以 @某个平台账号 形式标注来源',
    condition: { field: 'title', op: 'regex', value: '\\s@[A-Za-z0-9_.\\u4e00-\\u9fa5]{2,20}\\s*$' },
    action: 'hide',
  },
];

/** 平台词 + 搬运语境词同时出现，才算强特征（避免误伤"抖音运营教程"这类内容） */
const PLATFORM_REGEX = '抖音|快手|小红书|贴吧|知乎';
const REPOST_CONTEXT_REGEX = '神评|热评|合集|精选|盘点|搬运|网友|评论区|吧友|高赞|热榜|投稿|爆笑|名场面|沙雕';

const R_FEATURE_CONTEXT = [
  {
    id: 'platform-comment',
    why: '平台词 + 评论/合集类语境词，对应"抖音评论区搬运"',
    condition: {
      and: [
        { field: 'title', op: 'regex', value: PLATFORM_REGEX },
        { field: 'title', op: 'regex', value: REPOST_CONTEXT_REGEX },
      ],
    },
    action: 'hide',
  },
  {
    id: 'post-form',
    why: '贴吧/知乎/小红书帖子截图类视频的典型标题',
    condition: {
      and: [
        { field: 'title', op: 'regex', value: '贴吧|知乎|小红书' },
        { field: 'title', op: 'regex', value: '帖子|提问|回答|评论|吧友|网友|楼主|高赞' },
      ],
    },
    action: 'hide',
  },
  {
    id: 'tiny-clip',
    why: '20 秒以内的短视频 + 平台词，是抖音竖屏片搬运的常见形态',
    condition: {
      and: [
        { field: 'duration', op: 'le', value: 20 },
        { field: 'title', op: 'regex', value: PLATFORM_REGEX },
      ],
    },
    action: 'hide',
  },
  {
    id: 'peer-commentary',
    why: '「某人，他/她…」结构 + 短视频：锐评/吐槽区逐条点评他人。长度限制用来区分影视解说（通常 5 分钟以上）',
    condition: {
      and: [
        {
          field: 'title',
          op: 'regex',
          value: '^[^，,]{2,14}[，,][^。]{0,20}(?:他|她|全网|网友|老粉|评论区|弹幕)',
        },
        { field: 'duration', op: 'lt', value: 240 },
      ],
    },
    action: 'hide',
  },
];

/** 弱特征：只打标签或折叠，交给用户判断（防误杀） */
const R_FEATURE_SOFT = [
  {
    id: 'collection-words',
    why: '标题含搬运向的集锦词，但没提平台，可能只是本地合集',
    condition: { field: 'title', op: 'regex', value: '神评|热评|合集|盘点|精选' },
    action: 'fold',
    groupLabel: '可能是搬运集锦',
  },
  {
    id: 'upname-noise',
    why: 'UP 主名本身就是搬运号常见命名',
    condition: { field: 'owner.name', op: 'regex', value: '搬运|解说|精选|合集|盘点|每日更新' },
    action: 'badge',
    text: '搬运号候选',
  },
  {
    id: 'short-lowlike',
    why: '超短视频且互动量极低，常见于批量搬运的僵尸号',
    condition: {
      and: [
        { field: 'duration', op: 'lt', value: 25 },
        { field: 'stat.like', op: 'lt', value: 20 },
      ],
    },
    action: 'fold',
    groupLabel: '低互动超短视频',
  },
];

/* ------------------------------------------------------------------ */

function ruleToBpx(r) {
  const out = { condition: r.condition, action: r.action };
  if (r.pattern !== undefined) out.pattern = r.pattern;
  if (r.replacement !== undefined) out.replacement = r.replacement;
  if (r.text !== undefined) out.text = r.text;
  if (r.groupLabel !== undefined) out.groupLabel = r.groupLabel;
  return out;
}

/** JsonRulePlugin 旧标准格式：简单条件摊平成 field/op/value，复合条件保留 condition */
function ruleToLegacy(r) {
  const simple = r.condition.field && r.condition.op && 'value' in r.condition;
  const out = simple
    ? { field: r.condition.field, op: r.condition.op, value: r.condition.value, action: r.action }
    : { condition: r.condition, action: r.action };
  if (r.pattern !== undefined) out.pattern = r.pattern;
  if (r.replacement !== undefined) out.replacement = r.replacement;
  if (r.text !== undefined) out.text = r.text;
  if (r.groupLabel !== undefined) out.groupLabel = r.groupLabel;
  return out;
}

function bpxDoc({ id, name, description, rules }) {
  return {
    bpxVersion: 1,
    id,
    name,
    version: VERSION,
    description,
    license: 'MIT',
    licenseNote: '仅供个人过滤信息流使用，不分发任何被搬运内容。',
    author: AUTHOR,
    mounts: [{ slot: 'feed.pipe', id: id.split('.').pop(), title: name }],
    rules: rules.map(ruleToBpx),
  };
}

function legacyDoc({ id, name, description, rules, type = 'feed' }) {
  return {
    id,
    name,
    version: VERSION,
    description,
    author: AUTHOR.name,
    type,
    rules: rules.map(ruleToLegacy),
  };
}

function writeJson(file, obj) {
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  const kb = (fs.statSync(file).size / 1024).toFixed(1);
  console.log(`[bilipai] ${path.relative(ROOT, file)}  (${kb} KB, ${(obj.rules || []).length} 条规则)`);
}

/* ------------------------------------------------------------------ */

function buildFeature() {
  const guardRules = [...R_FEATURE_STRONG, ...R_FEATURE_CONTEXT, ...R_FEATURE_SOFT];
  // 保守档：把所有 hide 降级为 badge，只提示不隐藏
  const watchRules = guardRules.map((r) =>
    r.action === 'hide' ? { ...r, action: 'badge', text: '疑似搬运号' } : r,
  );

  const guardDesc =
    '自动屏蔽搬运抖音/贴吧/小红书/知乎内容的 UP 主：标题出现源头账号、平台名词与搬运语境共现、' +
    '超短视频带平台词时直接隐藏，其余可疑内容折叠或打标签。';
  const watchDesc =
    '同上，但只打标签不隐藏，适合先观察判定准确度再决定是否切换到 guard 档。';

  writeJson(
    path.join(OUT_DIR, 'brb-feature-guard.bpx.json'),
    bpxDoc({ id: 'community.local.brb-feature-guard', name: '搬运号过滤·隐藏档', description: guardDesc, rules: guardRules }),
  );
  writeJson(
    path.join(OUT_DIR, 'brb-feature-guard.json'),
    legacyDoc({ id: 'brb-feature-guard', name: '搬运号过滤·隐藏档', description: guardDesc, rules: guardRules }),
  );
  writeJson(
    path.join(OUT_DIR, 'brb-feature-watch.bpx.json'),
    bpxDoc({ id: 'community.local.brb-feature-watch', name: '搬运号过滤·观察档', description: watchDesc, rules: watchRules }),
  );
  writeJson(
    path.join(OUT_DIR, 'brb-feature-watch.json'),
    legacyDoc({ id: 'brb-feature-watch', name: '搬运号过滤·观察档', description: watchDesc, rules: watchRules }),
  );
}

function buildMidList(exportPath) {
  // Windows 记事本/PowerShell 另存为的 UTF-8 文件常带 BOM，JSON.parse 会直接报错，先剥掉
  const text = fs.readFileSync(exportPath, 'utf8').replace(/^\uFEFF/, '');
  const raw = JSON.parse(text);
  const list = Array.isArray(raw) ? raw : raw.blocked || [];
  const mids = [];
  for (const item of list) {
    const mid = Number(item.mid);
    if (Number.isFinite(mid) && mid > 0) mids.push(mid);
  }
  const uniq = [...new Set(mids)].sort((a, b) => a - b);

  if (!uniq.length) {
    console.warn('[bilipai] 导出文件里没有可用的 mid，跳过名单规则。');
    return;
  }
  if (uniq.length > 2000) {
    console.warn(`[bilipai] mid 数量 ${uniq.length} 偏多，单条规则可能拖慢匹配，建议分批。`);
  }

  // 分批：每 200 个 mid 一条规则，便于 BiliPai 侧逐条启停与排障
  const CHUNK = 200;
  const rules = [];
  for (let i = 0; i < uniq.length; i += CHUNK) {
    const part = uniq.slice(i, i + CHUNK);
    rules.push({
      condition: { field: 'owner.mid', op: 'in', value: part },
      action: 'hide',
    });
  }

  const description =
    `由网页端识别结果编译的精确黑名单，共 ${uniq.length} 个 UP（mid 精确匹配，不会误伤同名字号）。` +
    `生成时间 ${new Date().toISOString().slice(0, 10)}。`;
  const id = 'community.local.brb-mid-blocklist';
  const name = `搬运号名单·${uniq.length}`;

  writeJson(path.join(OUT_DIR, 'brb-mid-blocklist.bpx.json'), bpxDoc({ id, name, description, rules }));
  writeJson(path.join(OUT_DIR, 'brb-mid-blocklist.json'), legacyDoc({ id: 'brb-mid-blocklist', name, description, rules }));

  // 附带一份纯 mid 文本，便于人工核对或粘到 BiliPai 的"屏蔽用户"设置里
  fs.writeFileSync(path.join(OUT_DIR, 'blocked-mids.txt'), uniq.join('\n') + '\n', 'utf8');
  console.log(`[bilipai] ${path.join('bilipai', 'blocked-mids.txt')}  (${uniq.length} 个 mid，每行一个)`);
}

/* ------------------------------------------------------------------ */

fs.mkdirSync(OUT_DIR, { recursive: true });
buildFeature();

const i = process.argv.indexOf('--export');
if (i !== -1 && process.argv[i + 1]) {
  const p = path.resolve(process.cwd(), process.argv[i + 1]);
  if (!fs.existsSync(p)) {
    console.error(`[bilipai] 找不到导出文件：${p}`);
    process.exit(1);
  }
  buildMidList(p);
} else {
  console.log('[bilipai] 未提供 --export，只生成特征规则。加 --export <导出文件.json> 可同时生成精确名单。');
}

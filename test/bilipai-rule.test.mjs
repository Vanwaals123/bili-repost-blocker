/**
 * BiliPai 规则插件测试
 *
 * 这里做两件事：
 *   1. schema 合法性——生成的 JSON 必须能被 BiliPai 的 Rule 反序列化器接受；
 *      Rule 只有 field/op/value/condition/action/style/pattern/replacement/text/groupLabel
 *      这几个字段，多写一个未知字段在严格模式下会让整份插件加载失败。
 *   2. 语义正确性——用一个按 RuleEngine 语义移植的小求值器跑真实样本，
 *      确认规则真的拦得住搬运号，同时不误伤正常推荐。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const ruleDir = path.join(root, 'bilipai');
const fixtures = path.join(root, 'test', 'fixtures');

const KNOWN_RULE_KEYS = new Set([
  'field', 'op', 'value', 'condition', 'action',
  'style', 'pattern', 'replacement', 'text', 'groupLabel',
]);
const OPS = new Set(['eq', 'ne', 'lt', 'le', 'gt', 'ge', 'contains', 'startsWith', 'endsWith', 'regex', 'in']);
const ACTIONS = new Set(['hide', 'highlight', 'fold', 'badge', 'rewriteTitle']);

const files = fs.existsSync(ruleDir)
  ? fs.readdirSync(ruleDir).filter((f) => f.endsWith('.json')).sort()
  : [];

function load(name) {
  // 用户可能用记事本另存为带 BOM 的 UTF-8，读取时统一剥掉
  const text = fs.readFileSync(path.join(ruleDir, name), 'utf8').replace(/^\uFEFF/, '');
  return JSON.parse(text);
}

/* ---------- 按 RuleEngine 语义移植的求值器 ---------- */

function getField(video, field) {
  const parts = field.split('.');
  let cur = video;
  for (const p of parts) {
    if (cur == null) return undefined;
    cur = cur[p];
  }
  return cur;
}

function evalSimple(cond, video) {
  const fv = getField(video, cond.field);
  const rv = cond.value;
  switch (cond.op) {
    case 'eq': return fv === rv || String(fv) === String(rv);
    case 'ne': return !(fv === rv || String(fv) === String(rv));
    case 'lt': return Number(fv) < Number(rv);
    case 'le': return Number(fv) <= Number(rv);
    case 'gt': return Number(fv) > Number(rv);
    case 'ge': return Number(fv) >= Number(rv);
    case 'contains': return fv != null && String(fv).includes(String(rv));
    case 'startsWith': return fv != null && String(fv).startsWith(String(rv));
    case 'endsWith': return fv != null && String(fv).endsWith(String(rv));
    case 'regex': return fv != null && new RegExp(rv).test(String(fv));
    case 'in': return Array.isArray(rv) && rv.some((x) => Number(x) === Number(fv));
    default: return false;
  }
}

function evalCondition(cond, video) {
  if (!cond) return false;
  if (Array.isArray(cond.and)) return cond.and.every((c) => evalCondition(c, video));
  if (Array.isArray(cond.or)) return cond.or.some((c) => evalCondition(c, video));
  if (cond.field) return evalSimple(cond, video);
  return false;
}

/** 把一条规则（新 condition 形式或旧扁平形式）归一成 condition */
function ruleCondition(r) {
  return r.condition || { field: r.field, op: r.op, value: r.value };
}

function collectSimple(cond, out = []) {
  if (!cond) return out;
  if (Array.isArray(cond.and)) cond.and.forEach((c) => collectSimple(c, out));
  else if (Array.isArray(cond.or)) cond.or.forEach((c) => collectSimple(c, out));
  else out.push(cond);
  return out;
}

/* ---------- 真实样本 ---------- */

function loadRealFeed() {
  const p = path.join(fixtures, 'rcmd-sample.json');
  if (!fs.existsSync(p)) return [];
  const j = JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
  const items = j?.data?.item || j?.item || j?.data || [];
  return items
    .filter((it) => it && it.owner)
    .map((it) => ({
      title: it.title,
      duration: it.duration,
      owner: { mid: it.owner.mid, name: it.owner.name },
      stat: it.stat || {},
      bvid: it.bvid,
    }));
}

/* ---------- 测试 ---------- */

describe('BiliPai 规则插件', () => {
  test('bilipai 目录下有生成好的规则文件', () => {
    assert.ok(files.length >= 4, `期望至少 4 个文件，实际 ${files.length}：${files.join(', ')}`);
  });

  test('每个文件都是合法 JSON 且规则字段不越界', () => {
    for (const f of files) {
      const doc = load(f);
      assert.ok(Array.isArray(doc.rules) && doc.rules.length > 0, `${f} 应有非空 rules`);

      for (const r of doc.rules) {
        for (const k of Object.keys(r)) {
          assert.ok(KNOWN_RULE_KEYS.has(k), `${f} 出现 Rule 不认识的字段 "${k}"，严格反序列化会整份失败`);
        }
        assert.ok(ACTIONS.has(r.action), `${f} 出现未知动作 "${r.action}"`);
        for (const s of collectSimple(ruleCondition(r))) {
          assert.ok(OPS.has(s.op), `${f} 出现未知操作符 "${s.op}"`);
        }
      }
    }
  });

  test('.json 版本带 type=feed，.bpx.json 版本带 bpxVersion', () => {
    for (const f of files) {
      const doc = load(f);
      if (f.endsWith('.bpx.json')) {
        assert.equal(doc.bpxVersion, 1, `${f} 缺 bpxVersion`);
        assert.ok(doc.id && doc.name && doc.mounts, `${f} 缺 id/name/mounts`);
      } else {
        assert.equal(doc.type, 'feed', `${f} 的 type 必须是 feed（danmaku 规则不作用于信息流）`);
      }
    }
  });

  test('所有正则都能编译', () => {
    for (const f of files) {
      const doc = load(f);
      for (const r of doc.rules) {
        for (const s of collectSimple(ruleCondition(r))) {
          if (s.op === 'regex') {
            assert.doesNotThrow(() => new RegExp(s.value), `${f} 里正则写错：${s.value}`);
          }
        }
      }
    }
  });

  test('badge 规则带 text，fold 规则带 groupLabel', () => {
    for (const f of files) {
      const doc = load(f);
      for (const r of doc.rules) {
        if (r.action === 'badge') assert.ok(r.text, `${f} 的 badge 规则缺 text`);
        if (r.action === 'fold') assert.ok(r.groupLabel, `${f} 的 fold 规则缺 groupLabel`);
      }
    }
  });

  test('观察档不含任何 hide 动作', () => {
    const watch = files.filter((f) => f.includes('watch'));
    assert.ok(watch.length > 0, '应存在观察档');
    for (const f of watch) {
      for (const r of load(f).rules) {
        assert.notEqual(r.action, 'hide', `${f} 的观察档不应隐藏任何内容`);
      }
    }
  });

  test('隐藏档能拦住典型搬运标题', () => {
    const doc = load('brb-feature-guard.bpx.json');
    const shouldHit = [
      '抖音神评：这就是当代网友的战斗力',
      '抖音号 abc123 搞笑合集',
      '贴吧老哥的高赞回答，笑死我了',
      '小红书爆款笔记盘点',
      '知乎高赞：如何评价这件事',
    ];
    for (const title of shouldHit) {
      const hit = doc.rules.some(
        (r) => r.action === 'hide' && evalCondition(ruleCondition(r), { title, duration: 60, owner: { name: '某UP' }, stat: {} }),
      );
      assert.ok(hit, `应拦住：${title}`);
    }
  });

  test('不会误伤讨论这些平台的正常内容', () => {
    const doc = load('brb-feature-guard.bpx.json');
    const shouldMiss = [
      '抖音运营教程：新号如何冷启动',
      '我用抖音三个月，聊聊推荐算法',
      '关于小红书商业化的一点观察',
      '知乎的产品设计为什么让人上瘾',
      '贴吧文化考古：从帝吧出征说起',
    ];
    for (const title of shouldMiss) {
      const hit = doc.rules.some(
        (r) => r.action === 'hide' && evalCondition(ruleCondition(r), { title, duration: 480, owner: { name: '某UP' }, stat: {} }),
      );
      assert.ok(!hit, `不应拦住：${title}`);
    }
  });

  test('真实推荐流样本零误伤', (t) => {
    const feed = loadRealFeed();
    if (!feed.length) return t.skip('没有真实样本');
    const doc = load('brb-feature-guard.bpx.json');
    const hided = feed.filter((v) =>
      doc.rules.some((r) => r.action === 'hide' && evalCondition(ruleCondition(r), v)),
    );
    assert.equal(
      hided.length, 0,
      `真实推荐流被误伤 ${hided.length} 条：${hided.map((v) => v.title).join(' / ')}`,
    );
  });

  test('mid 名单规则的 value 全是正整数', () => {
    const p = path.join(ruleDir, 'brb-mid-blocklist.bpx.json');
    if (!fs.existsSync(p)) return; // 没跑过 --export 时不生成
    const doc = load('brb-mid-blocklist.bpx.json');
    for (const r of doc.rules) {
      const cond = ruleCondition(r);
      assert.equal(cond.field, 'owner.mid');
      assert.equal(cond.op, 'in');
      assert.ok(Array.isArray(cond.value) && cond.value.length > 0);
      for (const m of cond.value) {
        assert.equal(typeof m, 'number', 'mid 必须是数字，字符串会让 compareEquals 失效');
        assert.ok(Number.isInteger(m) && m > 0);
      }
    }
  });
});

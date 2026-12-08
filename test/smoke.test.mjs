/**
 * 油猴脚本冒烟测试
 * 目的：在没有浏览器的环境里验证构建产物能完成初始化，
 *      并且"吸收视频 → 判定 → 导出"这条主链路真的跑得通。
 * 运行：node --test test/
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..');
const SOURCE = fs.readFileSync(path.join(root, 'web/bili-repost-blocker.user.js'), 'utf8');

/* ---------- 最小 DOM 桩 ---------- */

function fakeElement(tag = 'div') {
  const el = {
    tagName: String(tag).toUpperCase(),
    style: {
      _p: {},
      setProperty(k, v) {
        this._p[k] = v;
      },
      removeProperty(k) {
        delete this._p[k];
      },
    },
    _attrs: {},
    children: [],
    className: '',
    textContent: '',
    innerHTML: '',
    title: '',
    setAttribute(k, v) {
      this._attrs[k] = String(v);
    },
    getAttribute(k) {
      return k in this._attrs ? this._attrs[k] : null;
    },
    hasAttribute(k) {
      return k in this._attrs;
    },
    removeAttribute(k) {
      delete this._attrs[k];
    },
    appendChild(c) {
      this.children.push(c);
      return c;
    },
    remove() {},
    addEventListener() {},
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    closest() {
      return null;
    },
    attachShadow() {
      return fakeShadow();
    },
    click() {},
    select() {},
  };
  return el;
}

function fakeShadow() {
  const nodes = {};
  return {
    innerHTML: '',
    addEventListener() {},
    getElementById(id) {
      if (!nodes[id]) nodes[id] = fakeElement(id);
      return nodes[id];
    },
  };
}

function makeContext() {
  const store = new Map();
  const timers = [];

  const doc = {
    readyState: 'complete',
    cookie: 'bili_jct=deadbeef; buvid3=abc',
    body: fakeElement('body'),
    documentElement: fakeElement('html'),
    createElement: (t) => fakeElement(t),
    querySelectorAll: () => [],
    querySelector: () => null,
    addEventListener() {},
    execCommand() {},
  };

  const win = {
    document: doc,
    location: { href: 'https://www.bilibili.com/', hostname: 'www.bilibili.com' },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout: (fn, ms) => {
      // 不真正执行，避免测试里出现无限重排循环
      timers.push(fn);
      return timers.length;
    },
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    confirm: () => false,
    console,
    Blob: class {},
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} },
  };
  win.window = win;
  win.self = win;
  win.globalThis = win;

  return vm.createContext(win);
}

function loadScript() {
  const ctx = makeContext();
  vm.runInContext(SOURCE, ctx, { filename: 'bili-repost-blocker.user.js' });
  return ctx;
}

/* ---------- 测试 ---------- */

describe('构建产物冒烟测试', () => {
  test('脚本能在最小 DOM 环境中完成初始化', () => {
    const ctx = loadScript();
    assert.ok(ctx.__BRB__, '应挂载 window.__BRB__ 调试入口');
    assert.equal(ctx.__BRB__.version, '1.0.1');
    assert.ok(ctx.__BRB__.state, '应完成 state 初始化');
    assert.equal(ctx.__BRB__.state.settings.enabled, true);
  });

  test('识别引擎被正确内联（函数可调用）', () => {
    const ctx = loadScript();
    const r = ctx.__BRB__.analyzeVideo({
      title: '抖音神评：这就是当代网友的战斗力',
      duration: 45,
      owner: { mid: 1, name: '每日精选', sign: '' },
    });
    assert.ok(r.score > 0, '内联的 analyzeVideo 应返回分项结果');
    assert.ok(Array.isArray(r.hits));
  });

  test('吸收视频 → 画像累积 → 导出 mid 主链路', () => {
    const ctx = loadScript();
    const api = ctx.__BRB__;
    const MID = 424242;

    const feed = [
      { bvid: 'BV1aa', title: '抖音神评：这就是当代网友的战斗力', duration: 45 },
      { bvid: 'BV1bb', title: '抖音搞笑合集第12期', duration: 38 },
      { bvid: 'BV1cc', title: '抖音号：abc123 搬运', duration: 52 },
    ];
    for (const v of feed) {
      api.ingest({ ...v, owner: { mid: MID, name: '每日精选' } }, 'test');
    }

    const p = api.state.profiles[MID];
    assert.ok(p, '应建立该 UP 的画像');
    assert.equal(Object.keys(p.videos).length, 3);
    assert.equal(p.verdict, 'block', `期望 block，实际 ${p.verdict}（score=${p.score}）`);

    const out = api.buildExport();
    assert.equal(out.version, 1);
    assert.ok(out.mids.includes(MID), '导出名单应包含被判定的 mid');
    assert.ok(out.blocked[0].reasons.length > 0, '导出应带判定依据');
  });

  test('同一标题重复出现不会虚增证据', () => {
    const ctx = loadScript();
    const api = ctx.__BRB__;
    const MID = 515151;
    const v = { title: '抖音神评：同一条', duration: 45, owner: { mid: MID, name: 'X' } };

    api.ingest({ ...v, bvid: '' }, 'dom');
    api.ingest({ ...v, bvid: 'BV1real' }, 'net');

    const p = api.state.profiles[MID];
    assert.equal(Object.keys(p.videos).length, 1, '同一标题跨来源应去重');
  });

  test('关闭总开关后不再吸收新视频', () => {
    const ctx = loadScript();
    const api = ctx.__BRB__;
    api.state.settings.enabled = false;
    api.ingest({ title: '抖音神评', duration: 30, owner: { mid: 999, name: 'A' } }, 'test');
    assert.equal(api.state.profiles[999], undefined);
  });

  test('健康 UP 不会被误判', () => {
    const ctx = loadScript();
    const api = ctx.__BRB__;
    const MID = 606060;
    const feed = [
      { bvid: 'BV2aa', title: '【原创动画】手书 第一集', duration: 420 },
      { bvid: 'BV2bb', title: '作画过程记录', duration: 900 },
      { bvid: 'BV2cc', title: '聊聊这周的更新', duration: 600 },
    ];
    for (const v of feed) {
      api.ingest({ ...v, owner: { mid: MID, name: '某某画师', sign: '原创作品，禁止搬运' } }, 'test');
    }
    assert.notEqual(api.state.profiles[MID].verdict, 'block');
  });
});

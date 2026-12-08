/**
 * 识别引擎单元测试
 * 运行：node --test test/
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  stripHtml,
  clockToSec,
  normalizeVideo,
  analyzeVideo,
  analyzeProfile,
  accountAnomaly,
  decide,
  mergeSettings,
  titleLeadOf,
  peerShapeOf,
  DEFAULT_SETTINGS,
} from '../shared/detector.mjs';

/* ---------------- 测试夹具 ---------------- */

const MID_COUNTER = { n: 100000 };
const nextMid = () => ++MID_COUNTER.n;

/** 造一条视频（默认模拟首页推荐卡片：无签名、无 tags、无 desc） */
function mkVideo(over = {}) {
  const v = {
    bvid: 'BV1xx411c7m' + String(Math.floor(Math.random() * 90) + 10),
    title: '',
    duration: 60,
    owner: { mid: nextMid(), name: '普通UP', sign: '' },
    ...over,
  };
  return v;
}

/** 造一个 UP 主画像，videos 传 { title, duration, score? }[]；score 缺省则现场计算 */
function mkProfile(over = {}, videos = []) {
  const p = {
    mid: nextMid(),
    name: '测试UP',
    sign: '',
    videos: {},
    upStats: {},
    ...over,
  };
  videos.forEach((v, i) => {
    const bvid = v.bvid || `BVtest${p.mid}_${i}`;
    const res = analyzeVideo(mkVideo({ ...v, owner: { ...p, mid: p.mid } }));
    p.videos[bvid] = {
      score: v.score ?? res.score,
      title: v.title,
      analyzedAt: Date.now(),
      originalDefense: res.hasOriginalDefense ? 1 : 0,
    };
  });
  return p;
}

/* ---------------- 1. 工具函数 ---------------- */

describe('工具函数', () => {
  test('stripHtml 去掉高亮标签与实体', () => {
    assert.equal(stripHtml('<em class="keyword">抖音</em>搬运&amp;合集'), '抖音搬运&合集');
    assert.equal(stripHtml(undefined), '');
  });

  test('clockToSec 解析 mm:ss 与 hh:mm:ss', () => {
    assert.equal(clockToSec('12:34'), 754);
    assert.equal(clockToSec('1:02:03'), 3723);
    assert.equal(clockToSec('00:19'), 19);
  });

  test('normalizeVideo 抹平不同接口字段', () => {
    const v = normalizeVideo({
      bvid: 'BV1',
      title: '<em>测试</em>',
      length: '05:20',
      owner: { mid: '42', name: '某人', sign: '侵删' },
      stat: { view: '1000' },
    });
    assert.equal(v.bvid, 'BV1');
    assert.equal(v.title, '测试');
    assert.equal(v.durationSec, 320);
    assert.equal(v.mid, 42);
    assert.equal(v.ownerSign, '侵删');
    assert.equal(v.stat.view, 1000);
  });
});

/* ---------------- 2. 视频层 ---------------- */

describe('analyzeVideo', () => {
  test('典型抖音搬运视频应超过命中线', () => {
    const r = analyzeVideo(
      mkVideo({
        title: '抖音神评：这就是当代网友的战斗力',
        duration: 45,
        owner: { mid: 1, name: '每日精选', sign: '视频来源网络，侵删' },
      })
    );
    assert.ok(r.score >= DEFAULT_SETTINGS.videoHitThreshold, `score=${r.score}`);
    assert.ok(r.hits.some((h) => h.id === 'up.signature'), '应识别签名免责声明');
  });

  test('原创手书/动画不应被命中', () => {
    const r = analyzeVideo(
      mkVideo({
        title: '【原创动画】我用一年时间做了这个手书',
        duration: 301,
        owner: { mid: 2, name: '某某画师', sign: '原创不易，谢谢支持' },
      })
    );
    assert.ok(r.score < DEFAULT_SETTINGS.videoHitThreshold, `score=${r.score}`);
    assert.ok(r.negatives.some((n) => n.id === 'original'), '应命中原创反证');
  });

  test('抖音运营教程属于内容主题，不应误杀', () => {
    const r = analyzeVideo(
      mkVideo({
        title: '抖音运营教程：新手7天起号实操',
        duration: 620,
        owner: { mid: 3, name: '电商老王', sign: '专注电商十年' },
      })
    );
    assert.ok(r.score < DEFAULT_SETTINGS.videoHitThreshold, `score=${r.score}`);
  });

  test('评论区搬运形态可被识别', () => {
    const r = analyzeVideo(
      mkVideo({ title: 'B站评论区有多离谱（第3期）', duration: 200, owner: { mid: 4, name: '沙雕日常' } })
    );
    assert.ok(r.score >= DEFAULT_SETTINGS.videoHitThreshold, `score=${r.score}`);
  });

  test('知乎/贴吧帖子搬运可被识别', () => {
    const r = analyzeVideo(
      mkVideo({
        title: '知乎高赞回答：为什么年轻人开始摆烂了',
        duration: 500,
        owner: { mid: 5, name: '文案搬运工', sign: '' },
      })
    );
    assert.ok(r.score >= DEFAULT_SETTINGS.videoHitThreshold, `score=${r.score}`);
  });

  test('小红书笔记搬运可被识别', () => {
    const r = analyzeVideo(
      mkVideo({
        title: '小红书爆款笔记合集：这5个穿搭思路真的绝',
        duration: 90,
        owner: { mid: 6, name: '穿搭精选集' },
      })
    );
    assert.ok(r.score >= DEFAULT_SETTINGS.videoHitThreshold, `score=${r.score}`);
  });

  test('自定义豁免词可压制判定', () => {
    const s = mergeSettings(DEFAULT_SETTINGS, { extraAllowKeywords: ['抖音神评'] });
    const r = analyzeVideo(
      mkVideo({ title: '抖音神评：xxx', duration: 45, owner: { mid: 7, name: 'X' } }),
      s
    );
    assert.ok(r.score < DEFAULT_SETTINGS.videoHitThreshold, `score=${r.score}`);
  });

  test('tag 命中搬运标记会加分', () => {
    const a = analyzeVideo(mkVideo({ title: '视频标题', duration: 300, owner: { mid: 8, name: 'A' } }));
    const b = analyzeVideo(
      mkVideo({ title: '视频标题', duration: 300, owner: { mid: 8, name: 'A' }, tags: ['搬运', '搞笑'] })
    );
    assert.ok(b.score > a.score);
    assert.ok(b.hits.some((h) => h.id === 'tag'));
  });
});

/* ---------------- 3. 账号结构异常 ---------------- */

describe('accountAnomaly', () => {
  test('投稿多粉丝少 → 异常', () => {
    const r = accountAnomaly({ follower: 800, archive: 600, level: 2 });
    assert.equal(r.hit, true);
    assert.ok(r.reasons.length >= 2);
  });

  test('正常中小 UP 不算异常', () => {
    const r = accountAnomaly({ follower: 20000, archive: 60, level: 5 });
    assert.equal(r.hit, false);
  });
});

/* ---------------- 4. UP 主层与 hardGate ---------------- */

describe('analyzeProfile / hardGate', () => {
  test('单条命中视频不足以定罪（无签名）', () => {
    const p = mkProfile({ name: '某某' }, [
      { title: '抖音神评：xxx', duration: 45 },
      { title: '我的生活日常vlog', duration: 600 },
      { title: '今天做了红烧肉', duration: 480 },
      { title: '聊聊考研', duration: 720 },
    ]);
    const a = analyzeProfile(p);
    assert.equal(a.hitVideos, 1);
    assert.equal(a.gate, false, `gateReason=${a.gateReason}`);
  });

  test('单条命中 + 签名自述搬运 → 通过 gate', () => {
    const p = mkProfile({ name: '某某', sign: '本号搬运，侵删' }, [
      { title: '抖音神评：xxx', duration: 45 },
    ]);
    const a = analyzeProfile(p);
    assert.equal(a.gate, true);
  });

  test('三条命中视频 → 判定为 block', () => {
    const p = mkProfile({ name: '每日精选', sign: '' }, [
      { title: '抖音神评：这就是当代网友的战斗力', duration: 45 },
      { title: '抖音搞笑合集第12期', duration: 38 },
      { title: '抖音号：abc123 搬运', duration: 52 },
    ]);
    const d = decide(p);
    assert.equal(d.verdict, 'block', `score=${d.score} gate=${d.gateReason}`);
  });

  test('两条命中 → 待确认而非直接拉黑', () => {
    const p = mkProfile({ name: '合集君' }, [
      { title: '抖音神评：这就是当代网友的战斗力', duration: 45 },
      { title: '抖音搞笑合集第12期', duration: 38 },
      { title: '红烧肉教程', duration: 500 },
      { title: '装修避坑指南', duration: 700 },
      { title: '聊聊考研', duration: 720 },
    ]);
    const d = decide(p);
    assert.notEqual(d.verdict, 'block');
  });

  test('原创声明多的号会被降权', () => {
    const withOrig = mkProfile({ name: '画师' }, [
      { title: '抖音神评：xxx', duration: 45 },
      { title: '抖音搞笑合集', duration: 38 },
      { title: '抖音搬运合集', duration: 40 },
      { title: '【原创】我的手书', duration: 300 },
      { title: '【原创】第二弹', duration: 300 },
    ]);
    const a = analyzeProfile(withOrig);
    assert.ok(a.reasons.some((r) => r.id === 'original'));
  });
});

/* ---------------- 5. 裁决与保护 ---------------- */

describe('decide 保护机制', () => {
  const repostVideos = [
    { title: '抖音神评：这就是当代网友的战斗力', duration: 45 },
    { title: '抖音搞笑合集第12期', duration: 38 },
    { title: '抖音号：abc123 搬运', duration: 52 },
  ];

  test('白名单中的 mid 永不拉黑', () => {
    const p = mkProfile({ name: '每日精选' }, repostVideos);
    const s = mergeSettings(DEFAULT_SETTINGS, { whitelistMids: [p.mid] });
    const d = decide(p, s);
    assert.equal(d.verdict, 'ignore');
    assert.equal(d.protected, true);
  });

  test('已认证大 UP 只标记不自动拉黑', () => {
    const p = mkProfile(
      { name: '每日精选', upStats: { follower: 2_000_000, archive: 3000, level: 6, official: true } },
      repostVideos
    );
    const d = decide(p);
    assert.equal(d.verdict, 'review');
    assert.equal(d.protected, true);
  });

  test('普通用户同一份证据会被拉黑', () => {
    const p = mkProfile(
      { name: '每日精选', upStats: { follower: 900, archive: 800, level: 2 } },
      repostVideos
    );
    const d = decide(p);
    assert.equal(d.verdict, 'block');
  });
});

/* ---------------- 6. 端到端场景回归 ---------------- */

describe('场景回归：应识别 VS 不应误杀', () => {
  const shouldBlock = [
    {
      name: '抖音搬运号',
      profile: { name: '每日搞笑精选' },
      videos: [
        { title: '抖音神评：这就是当代网友的战斗力', duration: 45 },
        { title: '抖音搞笑合集第12期', duration: 38 },
        { title: '评论区神回复，笑不活了', duration: 55 },
        { title: '网友评论：这谁顶得住', duration: 42 },
      ],
    },
    {
      name: '贴吧/知乎帖子搬运号',
      profile: { name: '帖子精选' },
      videos: [
        { title: '知乎高赞回答：为什么年轻人开始摆烂', duration: 480 },
        { title: '贴吧神帖：楼主经历了什么', duration: 520 },
        { title: '小红书爆款笔记合集', duration: 95 },
      ],
    },
    {
      name: '抖音评论区搬运号',
      profile: { name: '热评搬运', sign: '素材来自网络，侵删' },
      videos: [
        { title: '抖音评论区有多离谱（第5期）', duration: 88 },
        { title: '抖音神评：我笑到打鸣', duration: 60 },
      ],
    },
  ];

  const shouldNotBlock = [
    {
      name: '原创动画 UP',
      profile: { name: '某某画师', sign: '原创作品，禁止搬运，谢谢' },
      videos: [
        { title: '【原创动画】手书 第一集', duration: 420 },
        { title: '【原创动画】手书 第二集', duration: 500 },
        { title: '作画过程记录', duration: 900 },
      ],
    },
    {
      name: '科技测评 UP',
      profile: { name: '科技老王', upStats: { follower: 300000, archive: 200, level: 6 } },
      videos: [
        { title: '抖音为什么会让人上瘾？聊聊推荐算法', duration: 1200 },
        { title: '小红书和抖音的区别在哪', duration: 1000 },
        { title: '手机测评：这代值得买吗', duration: 1500 },
      ],
    },
    {
      name: '美食实拍 UP',
      profile: { name: '一人食', upStats: { follower: 50000, archive: 300, level: 5 } },
      videos: [
        { title: '深夜食堂：红烧肉教程', duration: 800 },
        { title: '实拍：街边小吃摊', duration: 600 },
        { title: '10块钱吃一天挑战', duration: 700 },
      ],
    },
    {
      name: '教程类 UP',
      profile: { name: '电商老王' },
      videos: [
        { title: '抖音运营教程：新手7天起号', duration: 1200 },
        { title: '小红书流量密码解析', duration: 1500 },
        { title: '知乎问答怎么写才有人看', duration: 1100 },
      ],
    },
  ];

  for (const c of shouldBlock) {
    test(`应识别：${c.name}`, () => {
      const p = mkProfile(c.profile, c.videos);
      const d = decide(p);
      assert.ok(
        d.verdict === 'block' || d.verdict === 'review',
        `${c.name} 期望 block/review，实际 ${d.verdict}（score=${d.score}, gate=${d.gateReason}）`
      );
    });
  }

  for (const c of shouldNotBlock) {
    test(`不应误杀：${c.name}`, () => {
      const p = mkProfile(c.profile, c.videos);
      const d = decide(p);
      assert.equal(d.verdict, 'ignore', `${c.name} 被误判为 ${d.verdict}（score=${d.score}）`);
    });
  }
});

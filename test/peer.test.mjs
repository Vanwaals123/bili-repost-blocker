/**
 * 点评同行（锐评 / 吐槽区）识别测试
 * 运行：node --test test/peer.test.mjs
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  titleLeadOf,
  peerShapeOf,
  analyzeProfile,
  decide,
  mergeSettings,
  DEFAULT_SETTINGS,
} from '../shared/detector.mjs';

/* ---------------- 标题结构 ---------------- */

describe('标题主体名提取', () => {
  test('正常的「某人，他…」结构能取出主体名', () => {
    assert.equal(titleLeadOf('华农兄弟，他知道大家想看竹鼠，于是自己吃成竹鼠模样'), '华农兄弟');
    assert.equal(titleLeadOf('笔吧评测室，他评了十年电脑，最后被自家店里的电脑评了'), '笔吧评测室');
    assert.equal(titleLeadOf('Yisa小翼酱，她跪进泥水里死死握住陌生人的手'), 'Yisa小翼酱');
  });

  test('功能词、书名号、数字开头不算主体名', () => {
    assert.equal(titleLeadOf('关于这个游戏的十个冷知识'), null);
    assert.equal(titleLeadOf('《流浪地球》，一部硬核科幻'), null);
    assert.equal(titleLeadOf('2024年最后一场雪，很多人没等到'), null);
    assert.equal(titleLeadOf('聊聊最近的重磅更新'), null);
    assert.equal(titleLeadOf('游戏教程，手把手带你上分'), null);
    assert.equal(titleLeadOf('没有任何标点的普通标题'), null);
  });

  test('单条人物评述结构可识别', () => {
    const s = peerShapeOf('军情D7处，他每次一出差，世界上就出大事');
    assert.ok(s);
    assert.equal(s.lead, '军情D7处');
    assert.equal(s.kind, 'person');

    const c = peerShapeOf('巫令儿，有人拿一张健身房自拍打假她的脸，结果全网替她打了一仗');
    assert.ok(c);
    assert.equal(c.lead, '巫令儿');

    assert.equal(peerShapeOf('原神新角色测评，抽不抽看完再决定'), null);
  });
});

/* ---------------- 账号级判定 ---------------- */

/** 造一个「每条视频讲一个不同的人」的账号 */
function peerProfile(titles, upStats) {
  const p = { mid: 900000001, name: '某锐评号', sign: '', upStats, videos: {} };
  titles.forEach((t, i) => {
    p.videos['BVpeer' + i] = { title: t, score: 0 };
  });
  return p;
}

// 取自真实样本（子休狐）的原始标题
const PEER_TITLES = [
  '小约翰可汗，没有他，你连冈比亚在地图上都找不到',
  '华农兄弟，他知道大家想看竹鼠，于是自己吃成竹鼠模样',
  '笔吧评测室，他评了十年电脑，最后被自家店里的电脑评了',
  '军情D7处，他每次一出差，世界上就出大事，老粉说参谋这是打素材去了',
  '泛式，大哥手滑打赏三千，主播追着他退款，理由是不退就得交税',
  '你的影月月，他腿上的骨头裂了一道缝，直播里先问的是攻略会不会断更',
  '巫令儿，有人拿一张健身房自拍打假她的脸，结果全网替她打了一仗',
];

describe('点评同行账号判定', () => {
  test('逐条点评不同对象的号能识别出来', () => {
    const p = peerProfile(PEER_TITLES, { follower: 3483, archive: 663, level: 4 });
    const a = analyzeProfile(p);
    assert.equal(a.peerCommentary, true, '应识别为点评同行');
    assert.equal(a.peerLeads, 7);
    assert.ok(a.leadSpread >= 0.9);
  });

  test('产量/粉丝异常的点评号直接拉黑', () => {
    const p = peerProfile(PEER_TITLES, { follower: 3483, archive: 663, level: 4 });
    const d = decide(p);
    assert.equal(d.verdict, 'block', `应拉黑，实际 ${d.verdict} score=${d.score}`);
  });

  test('账号本身健康的点评号只进待确认，不误伤影视解说', () => {
    const p = peerProfile(PEER_TITLES, { follower: 680000, archive: 420, level: 6 });
    const d = decide(p);
    assert.equal(d.verdict, 'review', `健康账号应只标记，实际 ${d.verdict}`);
    assert.equal(d.peerCommentary, true);
  });

  test('作品主题重复的正常 UP 不会被判为点评同行', () => {
    const p = peerProfile(
      [
        '原神深渊12层满星攻略，阵容搭配与手法讲解',
        '原神深渊12层速通，三套低配阵容实测',
        '原神新角色测评，抽不抽看完再决定',
        '原神每日委托速刷路线，十五分钟清零',
        '原神材料采集路线，一小时凑齐突破',
        '原神深渊11层满星，四星阵容也能过',
      ],
      { follower: 52000, archive: 90, level: 5 }
    );
    const d = decide(p);
    assert.equal(d.peerCommentary, false);
    assert.equal(d.verdict, 'ignore');
  });

  test('样本不足时不下结论', () => {
    const p = peerProfile(PEER_TITLES.slice(0, 3), { follower: 3483, archive: 663, level: 4 });
    assert.equal(analyzeProfile(p).peerCommentary, false, '少于 peerMinSamples 不应判定');
  });

  test('关闭开关后不再识别', () => {
    const p = peerProfile(PEER_TITLES, { follower: 3483, archive: 663, level: 4 });
    const s = mergeSettings(DEFAULT_SETTINGS, { detectPeerCommentary: false });
    assert.equal(analyzeProfile(p, s).peerCommentary, false);
    assert.equal(decide(p, s).verdict, 'ignore');
  });
});

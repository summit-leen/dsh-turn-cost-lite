/**
 * 纯 Node 测试：不需要 DSH 宿主，也不需要打包器。
 *
 * client.js 是给 `window.__ModuleLoader__` 的浏览器脚本，这里用 node:vm 造一个小环境把它跑起来，
 * 用 stub 抓住 factory 返回的模块对象，然后直接调用 `__internals` 里的纯函数与视图组件。
 * 时间全部显式传入，峰谷判定不受跑测试的机器时钟与时区影响。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';

const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8');

const React = {
  createElement(type, props, ...children) {
    return { type, props: props || {}, children };
  },
};

/** 在指定语言下加载一次模块，返回 `{ module, text }`。 */
function load(language) {
  let module;
  const window = {
    __ModuleLoader__: {
      load(definition) {
        if (definition.id !== 'dsh-turn-cost-lite') throw new Error(`unexpected id ${definition.id}`);
        module = definition.factory((name) => {
          if (name === 'react') return React;
          throw new Error(`unexpected require(${name})`);
        });
      },
    },
  };
  runInContext(SOURCE, createContext({ window, navigator: { language }, console }));
  if (!module) throw new Error('client.js did not register a module');
  return { module, internals: module.__internals };
}

const { module: zh, internals: I } = load('zh-CN');
const { module: en, internals: IE } = load('en-US');

/** 用 Map 模拟 turn.data（宿主确实传的是 Map）。 */
function turnWith(usage, time) {
  const data = new Map();
  if (usage) data.set('turn-tail', { tokenUsage: usage, time });
  return { data };
}

// 北京时间坐标（UTC 反推）：周二 10:30 = 高峰，周二 22:30 / 周六 10:30 / 节假日 10:30 = 空闲。
const PEAK = Date.parse('2026-12-08T02:30:00Z');
const NIGHT = Date.parse('2026-12-08T14:30:00Z');
const SATURDAY = Date.parse('2026-12-05T02:30:00Z');
const NATIONAL_DAY = Date.parse('2026-10-01T02:30:00Z');
const LUNCH_BREAK = Date.parse('2026-12-08T05:30:00Z');

test('模块契约：注册槽位、暴露测试钩子', () => {
  assert.deepEqual([...zh.inject], ['slots']);
  assert.equal(typeof zh.apply, 'function');
  assert.equal(typeof I.TurnCost, 'function');
});

test('峰谷判定按北京时间与节假日表', () => {
  assert.equal(I.isPeak(PEAK), true, '工作日 10:30');
  assert.equal(I.isPeak(LUNCH_BREAK), false, '12:00–14:00 是空闲');
  assert.equal(I.isPeak(NIGHT), false, '22:30');
  assert.equal(I.isPeak(SATURDAY), false, '周末全天');
  assert.equal(I.isPeak(NATIONAL_DAY), false, '法定节假日全天');
  assert.equal(I.isPeak(Date.parse('2027-06-09T02:30:00Z')), false, '2027 节假日表也生效');
});

test('计价：空闲时段按未命中价 1 元/百万', () => {
  const result = I.priceUsage({ uncachedInputTokens: 1_000_000, outputTokens: 0, model: 'deepseek-flash' }, NIGHT);
  assert.equal(result.kind, 'priced');
  assert.equal(result.id, 'deepseek-flash');
  assert.ok(Math.abs(result.cost - 1) < 1e-9);
});

test('计价：高峰价翻倍，缓存命中走命中价，缓存写入按未命中价', () => {
  const hit = I.priceUsage({ cacheReadTokens: 1_000_000, model: 'deepseek-flash' }, PEAK);
  assert.ok(Math.abs(hit.cost - 0.04) < 1e-9, '命中 0.04/百万');

  const write = I.priceUsage({ cacheWriteTokens: 1_000_000, model: 'deepseek-flash' }, PEAK);
  assert.ok(Math.abs(write.cost - 2) < 1e-9, '写入按 2/百万');

  const out = I.priceUsage({ outputTokens: 1_000_000, model: 'deepseek-flash' }, PEAK);
  assert.ok(Math.abs(out.cost - 8) < 1e-9, '输出 8/百万');
});

test('计价：V4-Pro 用自己的一行价目', () => {
  const result = I.priceUsage({ uncachedInputTokens: 1_000_000, route: { provider: 'deepseek', model: 'deepseek-v4-pro' } }, NIGHT);
  assert.equal(result.id, 'deepseek-v4-pro');
  assert.ok(Math.abs(result.cost - 4.5) < 1e-9);
});

test('计价：官方别名映射到现行模型', () => {
  for (const model of ['deepseek-v4-flash', 'deepseek-v4-flash-vision-exp', 'deepseek-flash-latest']) {
    const result = I.priceUsage({ uncachedInputTokens: 1_000_000, model }, NIGHT);
    assert.equal(result.kind, 'priced', model);
    assert.equal(result.id, 'deepseek-flash', model);
    assert.equal(result.model, model);
  }
});

test('计价：不诚实于账单的情况只给 token', () => {
  const unknown = I.priceUsage({ uncachedInputTokens: 1000, model: 'deepseek-v5-mega' }, PEAK);
  assert.equal(unknown.kind, 'tokens');
  assert.equal(unknown.reason, 'noPrice');

  const thirdParty = I.priceUsage({ uncachedInputTokens: 1000, route: { provider: 'openrouter', model: 'deepseek-flash' } }, PEAK);
  assert.equal(thirdParty.kind, 'tokens');
  assert.equal(thirdParty.reason, 'thirdParty');

  const mixed = I.priceUsage({ uncachedInputTokens: 1000, routes: [{ model: 'deepseek-flash' }, { model: 'deepseek-v4-pro' }] }, PEAK);
  assert.equal(mixed.kind, 'tokens');
  assert.equal(mixed.reason, 'mixed');

  const noRoute = I.priceUsage({ uncachedInputTokens: 1000 }, PEAK);
  assert.equal(noRoute.kind, 'tokens');
  assert.equal(noRoute.reason, 'noRoute');

  assert.equal(I.priceUsage({}, PEAK), null, '零用量不渲染');
});

test('视图：金额芯片与提示文案', () => {
  const node = I.TurnCost({ turn: turnWith({ uncachedInputTokens: 1_000_000, outputTokens: 0, model: 'deepseek-flash' }, NIGHT) });
  assert.equal(node.type, 'span');
  assert.equal(node.props['data-turn-cost-lite'], 'deepseek-flash');
  assert.deepEqual(node.children, ['本轮 ≈¥1.00']);
  assert.match(node.props.title, /空闲时段/);
  assert.match(node.props.title, /输入 未命中 1,000,000/);
  assert.match(node.props.title, /单价 元\/百万/);
});

test('视图：英文环境切换文案', () => {
  const node = IE.TurnCost({ turn: turnWith({ outputTokens: 1_000_000, model: 'deepseek-flash' }, PEAK) });
  assert.deepEqual(node.children, ['Turn ≈¥8.00']);
  assert.match(node.props.title, /peak hours/);
});

test('视图：无法计价时显示 token 与原因', () => {
  const node = I.TurnCost({ turn: turnWith({ uncachedInputTokens: 1_000, outputTokens: 200 }, NIGHT) });
  assert.equal(node.props['data-turn-cost-lite'], 'tokens-only');
  assert.deepEqual(node.children, ['本轮 1.2k tok']);
  assert.match(node.props.title, /没有上报 provider \/ model/);

  const thirdParty = I.TurnCost({ turn: turnWith({ uncachedInputTokens: 1000, route: { provider: 'openrouter', model: 'deepseek-flash' } }, NIGHT) });
  assert.match(thirdParty.props.title, /非官方 DeepSeek 路由/);
});

test('视图：没有用量时什么都不渲染', () => {
  assert.equal(I.TurnCost({ turn: turnWith(null) }), null);
  assert.equal(I.TurnCost({}), null);
});

test('节假日表：覆盖范围之外的年份照常计价但会标注', () => {
  const result = I.priceUsage({ uncachedInputTokens: 1_000_000, model: 'deepseek-flash' }, Date.parse('2028-01-05T02:30:00Z'));
  assert.equal(result.kind, 'priced');
  assert.equal(result.holidaysCovered, false);
  const node = I.TurnCost({ turn: turnWith({ uncachedInputTokens: 1_000_000, model: 'deepseek-flash' }, Date.parse('2028-01-05T02:30:00Z')) });
  assert.match(node.props.title, /2027/);
});

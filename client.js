/**
 * Client half of dsh-turn-cost-lite: one inline chip under each finished turn.
 *
 * It rides the `conversation.chat.turnTail` slot and prices the token usage the
 * host already reports for that turn — it does not talk to the network, read the
 * account balance, or keep state. Whatever the provider reported is what gets
 * priced; when the route cannot be priced honestly (unknown model, third-party
 * route, several models inside one turn) the chip degrades to token counts
 * instead of showing a number that would not match the bill.
 *
 * Price source: https://api-docs.deepseek.com/zh-cn/quick_start/pricing
 * (snapshot 2026-12-08, CNY per million tokens). Peak windows are Beijing time
 * Monday–Friday 09:00–12:00 and 14:00–18:00 excluding Chinese statutory holidays;
 * everything else, including weekends and holidays, is billed at the off-peak
 * half price.
 */
window.__ModuleLoader__.load({
  id: 'dsh-turn-cost-lite',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    // ---------- 展示语言 ----------

    const LANG = (typeof navigator !== 'undefined' && navigator.language) || 'zh-CN';
    const ZH = /^zh/i.test(LANG);

    const TEXT = {
      turn: ZH ? '本轮' : 'Turn',
      approx: '≈¥',
      peak: ZH ? '高峰时段' : 'peak hours',
      offPeak: ZH ? '空闲时段' : 'off-peak',
      noPrice: ZH ? '该模型没有内置单价，只显示 token' : 'no built-in price for this model, tokens only',
      thirdParty: ZH ? '非官方 DeepSeek 路由，不按官方价估算' : 'not an official DeepSeek route, not priced',
      mixed: ZH ? '本轮跨多个模型，聚合用量无法按单一价格还原，只显示 token' : 'this turn spans several models, tokens only',
      noRoute: ZH ? '本轮没有上报 provider / model，只显示 token' : 'this turn reported no provider / model, tokens only',
      inputMiss: ZH ? '输入 未命中' : 'input miss',
      inputHit: ZH ? '输入 命中' : 'input hit',
      inputWrite: ZH ? '缓存写入' : 'cache write',
      output: ZH ? '输出' : 'output',
      rates: ZH ? '单价 元/百万' : 'rates CNY / 1M',
    };

    // ---------- 价格表（官方价目页快照，元 / 百万 tokens）----------

    const DEEPSEEK_PRICES = {
      'deepseek-flash': {
        label: 'DeepSeek-V4.1-Flash',
        offPeak: { hit: 0.02, miss: 1, out: 4 },
        peak: { hit: 0.04, miss: 2, out: 8 },
      },
      'deepseek-v4-pro': {
        label: 'DeepSeek-V4-Pro',
        offPeak: { hit: 0.15, miss: 4.5, out: 13.5 },
        peak: { hit: 0.3, miss: 9, out: 27 },
      },
    };

    /**
     * 官方改名与快照别名，按官方价目页脚注：`deepseek-v4-flash`、
     * `deepseek-v4-flash-vision-exp` 仍可调用，但由 V4.1-Flash 提供服务并按 Flash 价计费。
     * 只收官方文档点名过的名字；家族词（flash / pro / chat）不做模糊匹配，否则下一代
     * 模型会被自信地按上一代价格展示。
     */
    const DEEPSEEK_ALIASES = {
      'deepseek-v4-flash': 'deepseek-flash',
      'deepseek-v4-flash-vision-exp': 'deepseek-flash',
      'deepseek-v4-flash-0731': 'deepseek-flash',
      'deepseek-v4.1-flash': 'deepseek-flash',
      'deepseek-v4.1-flash-1017': 'deepseek-flash',
      'deepseek-flash-latest': 'deepseek-flash',
      'deepseek-v4-flash-latest': 'deepseek-flash',
      'deepseek-v4-pro-0813': 'deepseek-v4-pro',
      'deepseek-v4-pro-latest': 'deepseek-v4-pro',
    };

    /**
     * 中国法定节假日放假日期（闭区间，北京时间日历日）：
     * 2026 年取国办发明电〔2025〕7号，2027 年取国办发明电〔2026〕10号。
     * 官方口径是「周一至周五（不含法定节假日）9:00–12:00、14:00–18:00 为高峰」，
     * 所以调休上班的周六仍是空闲时段——这里只需要「放假日期」。
     * 次年的安排通常在前一年 11 月发布；表未覆盖当前年份时，芯片标注「节假日表未覆盖」。
     */
    const HOLIDAY_RANGES = [
      ['2026-01-01', '2026-01-03'],
      ['2026-02-15', '2026-02-23'],
      ['2026-04-04', '2026-04-06'],
      ['2026-05-01', '2026-05-05'],
      ['2026-06-19', '2026-06-21'],
      ['2026-09-25', '2026-09-27'],
      ['2026-10-01', '2026-10-07'],
      ['2027-01-01', '2027-01-03'],
      ['2027-02-05', '2027-02-13'],
      ['2027-04-03', '2027-04-05'],
      ['2027-05-01', '2027-05-05'],
      ['2027-06-09', '2027-06-09'],
      ['2027-09-15', '2027-09-15'],
      ['2027-10-01', '2027-10-07'],
    ];
    const HOLIDAYS_COVERED_THROUGH = 2027;

    /** 闭区间展开成日期键集合；非法日期跳过，不静默滚到别的日子。 */
    function expandHolidays(ranges) {
      const set = new Set();
      const DAY = 24 * 60 * 60 * 1000;
      for (const range of ranges) {
        const [from, to] = range;
        if (typeof from !== 'string' || typeof to !== 'string') continue;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) continue;
        const start = Date.parse(`${from}T00:00:00Z`);
        const end = Date.parse(`${to}T00:00:00Z`);
        if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
        if (new Date(start).toISOString().slice(0, 10) !== from) continue;
        if (new Date(end).toISOString().slice(0, 10) !== to) continue;
        for (let at = start; at <= end; at += DAY) set.add(new Date(at).toISOString().slice(0, 10));
      }
      return set;
    }

    const HOLIDAYS = expandHolidays(HOLIDAY_RANGES);

    // ---------- 峰谷判定 ----------

    const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

    /** 北京时间下的日期键、星期与时钟（与运行机器时区无关）。 */
    function beijingParts(ms) {
      const shifted = new Date(ms + BEIJING_OFFSET_MS);
      return {
        dateKey: shifted.toISOString().slice(0, 10),
        dow: shifted.getUTCDay(),
        hour: shifted.getUTCHours(),
        year: shifted.getUTCFullYear(),
      };
    }

    function isPeak(ms) {
      const at = Number.isFinite(ms) ? ms : Date.now();
      const { dateKey, dow, hour } = beijingParts(at);
      if (dow === 0 || dow === 6) return false;
      if (HOLIDAYS.has(dateKey)) return false;
      return (hour >= 9 && hour < 12) || (hour >= 14 && hour < 18);
    }

    // ---------- 用量与路由 ----------

    const count = (value) => {
      const n = Number(value);
      return Number.isFinite(n) && n > 0 ? n : 0;
    };

    /**
     * 四桶 token。`uncachedInputTokens` 是缓存未命中的输入，`cacheReadTokens` 是命中，
     * `cacheWriteTokens` 是写入缓存的输入——官方对写入部分按未命中价计费，所以下面
     * 把它并入 miss 单价。
     */
    function bucketsOf(usage) {
      const miss = count(usage.uncachedInputTokens);
      const hit = count(usage.cacheReadTokens);
      const write = count(usage.cacheWriteTokens);
      const output = count(usage.outputTokens);
      return { miss, hit, write, output, total: miss + hit + write + output };
    }

    /** 本轮的 provider/model 归属：新版宿主给 `routes` 数组，旧版/单次给 `route`。 */
    function routesOf(usage) {
      if (Array.isArray(usage.routes)) {
        return usage.routes.filter((route) => route && typeof route === 'object');
      }
      if (usage.route && typeof usage.route === 'object') return [usage.route];
      if (typeof usage.model === 'string' && usage.model) {
        return [{ model: usage.model, provider: usage.provider }];
      }
      return [];
    }

    /** 从 turn 的各类句柄里找出官方算好的本轮用量。 */
    function findTurnUsage(turn) {
      if (!turn) return undefined;
      const maps = [turn.data, turn.turn && turn.turn.data, turn.location && turn.location.data];
      for (const map of maps) {
        if (!map || typeof map.get !== 'function') continue;
        for (const key of ['turn-tail', 'turnTail']) {
          const value = map.get(key);
          if (value && value.tokenUsage) return { usage: value.tokenUsage, time: value.time };
        }
      }
      for (const direct of [turn.tokenUsage, turn.turn && turn.turn.tokenUsage]) {
        if (direct) return { usage: direct, time: turn.time };
      }
      return undefined;
    }

    // ---------- 计价 ----------

    /**
     * 把路由解析成价格行。返回 { table, id, model } 或 { reason }：
     * · 多路由：聚合后的四桶无法按单一价格还原；
     * · 第三方路由上的 deepseek-* 同名模型按各自规则扣费，用官方价换算与账单无关；
     * · 表里没有的模型一律不猜价。
     */
    function resolvePrice(routes) {
      if (routes.length === 0) return { reason: 'noRoute' };
      if (routes.length > 1) return { reason: 'mixed' };
      const route = routes[0];
      const model = typeof route.model === 'string' ? route.model.trim() : '';
      const provider = typeof route.provider === 'string' ? route.provider.trim() : '';
      if (!model) return { reason: 'noRoute' };
      if (provider && !/deepseek/i.test(provider)) return { reason: 'thirdParty' };
      const id = DEEPSEEK_ALIASES[model] || model;
      const table = DEEPSEEK_PRICES[id];
      if (!table) return { reason: 'noPrice', model };
      return { table, id, model };
    }

    function priceUsage(usage, time) {
      const buckets = bucketsOf(usage);
      if (buckets.total === 0) return null;
      const routes = routesOf(usage);
      const resolved = resolvePrice(routes);
      if (resolved.reason) return { kind: 'tokens', buckets, reason: resolved.reason, model: resolved.model };

      const peak = isPeak(time);
      const rate = peak ? resolved.table.peak : resolved.table.offPeak;
      const cost = ((buckets.miss + buckets.write) * rate.miss + buckets.hit * rate.hit + buckets.output * rate.out) / 1e6;
      const { year } = beijingParts(Number.isFinite(time) ? time : Date.now());
      return {
        kind: 'priced',
        buckets,
        cost,
        peak,
        rate,
        table: resolved.table,
        id: resolved.id,
        model: resolved.model,
        holidaysCovered: year <= HOLIDAYS_COVERED_THROUGH,
      };
    }

    // ---------- 格式化 ----------

    const formatInteger = (value) => String(Math.round(Number(value) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

    function formatMoney(value) {
      if (value >= 1) return value.toFixed(2);
      if (value >= 0.1) return value.toFixed(3);
      return value.toFixed(4);
    }

    function formatTokens(value) {
      const n = Number(value) || 0;
      if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
      if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k`;
      return String(Math.round(n));
    }

    // ---------- 视图 ----------

    function TurnCost(props) {
      const found = findTurnUsage(props && props.turn);
      if (!found) return null;
      const result = priceUsage(found.usage, found.time);
      if (result === null) return null;

      const { buckets } = result;
      const detail = [
        `${TEXT.inputMiss} ${formatInteger(buckets.miss)}`,
        `${TEXT.inputHit} ${formatInteger(buckets.hit)}`,
        ...(buckets.write ? [`${TEXT.inputWrite} ${formatInteger(buckets.write)}`] : []),
        `${TEXT.output} ${formatInteger(buckets.output)}`,
      ].join(' · ');

      let label;
      const title = [];
      if (result.kind === 'priced') {
        label = `${TEXT.turn} ${TEXT.approx}${formatMoney(result.cost)}`;
        title.push(
          `${TEXT.turn} ${TEXT.approx}${formatMoney(result.cost)}（${result.table.label}，${result.peak ? TEXT.peak : TEXT.offPeak}）`,
          detail,
          `${TEXT.rates}：${ZH ? '命中' : 'hit'} ${result.rate.hit} · ${ZH ? '未命中' : 'miss'} ${result.rate.miss} · ${ZH ? '输出' : 'out'} ${result.rate.out}`,
        );
        if (result.id !== result.model) title.push(`${ZH ? '别名' : 'alias'} ${result.model} → ${result.id}`);
        if (!result.holidaysCovered) {
          title.push(ZH ? `节假日表只覆盖到 ${HOLIDAYS_COVERED_THROUGH} 年，本时段按工作日口径判定` : `holiday table covers through ${HOLIDAYS_COVERED_THROUGH}; this turn was judged by weekday only`);
        }
      } else {
        label = `${TEXT.turn} ${formatTokens(buckets.total)} tok`;
        title.push(label, detail, TEXT[result.reason] || TEXT.noPrice);
        if (result.model) title.push(`${ZH ? '模型' : 'model'} ${result.model}`);
      }

      return h(
        'span',
        {
          'data-turn-cost-lite': result.kind === 'priced' ? result.id : 'tokens-only',
          title: title.join('\n'),
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            margin: '4px 0 0',
            padding: '1px 7px',
            borderRadius: '999px',
            fontSize: '11.5px',
            lineHeight: '18px',
            fontVariantNumeric: 'tabular-nums',
            color: 'var(--dsh-color-text-tertiary, currentColor)',
            background: 'var(--dsh-color-fill-quiet, rgba(127, 127, 127, 0.10))',
            border: '1px solid var(--dsh-color-border-quiet, rgba(127, 127, 127, 0.22))',
            cursor: 'help',
          },
        },
        label,
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
          name: 'conversation.chat.turnTail',
          id: 'turn-cost-lite',
          order: 30,
        }, TurnCost));
      },
      /** 测试钩子：纯函数不经过 React 就能验，组件本身也可直接调用。 */
      __internals: {
        TurnCost,
        bucketsOf,
        expandHolidays,
        findTurnUsage,
        formatMoney,
        formatTokens,
        isPeak,
        priceUsage,
        resolvePrice,
        routesOf,
        DEEPSEEK_ALIASES,
        DEEPSEEK_PRICES,
        HOLIDAYS,
      },
    };
  },
});

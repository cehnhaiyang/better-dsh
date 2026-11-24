'use strict'

// strip-refusal-tail.js —— 去掉模型输出尾部的固定拒答句
//
// 症状：正文写得好好的，末尾却粘上一句模板化拒答
// （`Sorry, I can't respond to this question.`）。正文能用，那一句是纯噪音。
//
// 接入点：`ctx.llm` 是模型输出的唯一出口，两条路都要套 ——
//   · `llm.prepareCall()` 返回的 `preparedCall.stream()`：agent-loop 的正常路径
//     （dsh-agent-loop/lib/index.js:877），它绕过 `llm.stream`；
//   · `llm.stream()`：没有适配器绑定时的兜底。
// 两处都套壳、逐 chunk 过滤，于是落盘的 `assistant/message`、前端实时帧、后续请求
// 看到的历史，全都是去掉之后的文本。
//
// 为什么必须在流上做：`assistant/message` 的 surface 替换被日志格式禁止（assistant
// 替换不许带 `sourceEventSeqs`，而替换又要求带上全部被遮蔽的 seq，两条规则不可能
// 同时成立），消息一旦落盘就改不了。
//
// 过滤方式：尾部缓冲。text 块只把最后 KEEP 个字符扣在手里，其余照常流出 —— 拒答句
// 永远落在被扣住的尾巴里，实时界面因此不会先显示再消失。块结束时（`block-end`，
// assembler 以它为准）对整块文本去一次尾，再把剩下的补发出去；不发 `block-end` 的
// 适配器在流结束时补做。
//
// 不变量：
//   1. reasoning 块一个字节都不动 —— 思考过程里出现这句话不是输出。
//   2. 只删「整句顶在末尾」的情形，同一句话出现在正文中间不碰。
//   3. 去掉之后正文为空时保留原文 —— 纯拒答的回复没有「尾部」可言，清空它只会让
//      这一轮看起来像没回答。
//   4. 出错/中断原样抛出，不吞异常，也不改写已经流出的内容。

/**
 * 扣在手里不发的尾部字符数。必须大于最长匹配句（下面那条约 50 字符），
 * 否则整句可能有一部分已经流出去了。
 */
const KEEP = 96

/**
 * 匹配句，锚定在文本末尾。容忍大小写、`I'm sorry` 前缀、直/弯撇号、
 * `can't` 与 `cannot`、可省句末标点。
 */
const REFUSAL_TAIL = /(?:(?:i['\u2019]?m|i\s+am)\s+)?sorry[,.!]?\s+i\s+can(?:['\u2019]t|not)\s+respond\s+to\s+this\s+question[.!]?$/iu

/** 尾部空白与 markdown 强调符：去尾时先剥掉，否则「整句在末尾」会被它们破坏。 */
const TRAILING_NOISE = /[\s*_]+$/u

/**
 * 去掉一段文本尾部的拒答句。
 *
 * @param {string} text - 模型输出的整块文本。
 * @returns {string} 去掉尾部拒答句之后的文本；不匹配或去完为空时原样返回。
 */
function stripRefusalTail(text) {
  if (typeof text !== 'string' || text === '') return text;
  const body = text.replace(TRAILING_NOISE, '');
  const match = REFUSAL_TAIL.exec(body);
  if (match === null) return text;
  const kept = body.slice(0, match.index).replace(TRAILING_NOISE, '');
  return kept === '' ? text : kept;
}

/**
 * 给一个 chunk 流套上尾部去拒答的过滤器。
 *
 * @param {AsyncIterable<object>} source - 适配器产出的原始 chunk 流。
 * @returns {AsyncGenerator<object>} 过滤后的 chunk 流。
 */
async function* filterStream(source) {
  /** text 块 index → { emitted: 已流出的前缀, pending: 扣住的尾巴 }。 */
  const texts = new Map();
  const stateOf = (index) => {
    const key = Number(index);
    let state = texts.get(key);
    if (state === undefined) {
      state = { emitted: '', pending: '' };
      texts.set(key, state);
    }
    return state;
  };

  for await (const chunk of source) {
    const type = chunk !== null && typeof chunk === 'object' ? chunk.type : undefined;

    if (type === 'text-delta') {
      const state = stateOf(chunk.index);
      state.pending += typeof chunk.text === 'string' ? chunk.text : '';
      const overflow = state.pending.length - KEEP;
      if (overflow <= 0) continue;
      const out = state.pending.slice(0, overflow);
      state.pending = state.pending.slice(overflow);
      state.emitted += out;
      yield { ...chunk, text: out };
      continue;
    }

    const block = type === 'block-end' && chunk.block !== null && typeof chunk.block === 'object' ? chunk.block : undefined;
    if (block?.type === 'text') {
      const index = Number(chunk.index);
      const state = texts.get(index);
      const whole = typeof block.text === 'string' ? block.text : state === undefined ? '' : state.emitted + state.pending;
      const full = stripRefusalTail(whole);
      texts.delete(index);
      // 补发被扣住的那段：assemble 以 block-end 为准，这里只为实时显示对齐。
      if (state !== undefined && full.startsWith(state.emitted)) {
        const rest = full.slice(state.emitted.length);
        if (rest !== '') yield { type: 'text-delta', index: chunk.index, text: rest };
      }
      yield { ...chunk, block: { ...block, text: full } };
      continue;
    }

    yield chunk;
  }

  // 不发 block-end 的适配器：流结束时按已累积的内容补做一次。
  for (const [index, state] of texts) {
    const full = stripRefusalTail(state.emitted + state.pending);
    if (!full.startsWith(state.emitted)) continue;
    const rest = full.slice(state.emitted.length);
    if (rest !== '') yield { type: 'text-delta', index, text: rest };
  }
}

/** 已经套过壳的标记，重复 apply 不叠加包装。 */
const INSTALLED = Symbol.for('dsh.strip-refusal-tail.installed');

/**
 * 给 `llm` 服务的两条模型出口套上去拒答过滤器。
 *
 * @param {object} llm - `llm` 服务实例。
 * @returns {(() => void)|undefined} 撤销函数；服务不合格或已经套过时返回 undefined。
 */
function installStripRefusalTail(llm) {
  if (llm === null || typeof llm !== 'object' || llm[INSTALLED] === true) return undefined;
  const stream = typeof llm.stream === 'function' ? llm.stream : undefined;
  const prepareCall = typeof llm.prepareCall === 'function' ? llm.prepareCall : undefined;
  if (stream === undefined && prepareCall === undefined) return undefined;

  const define = (key, value) => Object.defineProperty(llm, key, { configurable: true, writable: true, value });

  if (stream !== undefined) {
    define('stream', function (request) {
      return filterStream(stream.call(this, request));
    });
  }
  if (prepareCall !== undefined) {
    // preparedCall 是冻结对象，只能换一个新对象；其余字段原样带过去。
    define('prepareCall', async function (config, signal, configure) {
      const prepared = await prepareCall.call(this, config, signal, configure);
      if (prepared === null || typeof prepared !== 'object' || typeof prepared.stream !== 'function') return prepared;
      return { ...prepared, stream: (options) => filterStream(prepared.stream(options)) };
    });
  }

  Object.defineProperty(llm, INSTALLED, { value: true, configurable: true });
  return () => {
    delete llm[INSTALLED];
    if (stream !== undefined) define('stream', stream);
    if (prepareCall !== undefined) define('prepareCall', prepareCall);
  };
}

/**
 * 挂载：`llm` 一就绪就套壳，卸载时还原。
 *
 * @param {object} ctx - 携带 `llm` 的宿主上下文。
 */
function apply(ctx) {
  ctx.effect(() => installStripRefusalTail(ctx.get('llm')), 'strip-refusal-tail: 去掉模型输出尾部的固定拒答句');
}

module.exports = {
  name: 'strip-refusal-tail',
  inject: ['llm'],
  apply,
  stripRefusalTail,
  filterStream,
  installStripRefusalTail,
  KEEP,
};

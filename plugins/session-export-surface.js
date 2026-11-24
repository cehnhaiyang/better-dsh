/**
 * 让「复制会话为 Markdown」只导出会话列表里真实存在的内容。
 *
 * 病灶：`/api/session.markdown` 调 `sessionQuery.readSession()` 拿**完整原始日志**，
 * 再交给 `formatSessionMarkdown`；而它的 `collectTurns` 只认 `surfaceOp === 'append'`，
 * 于是 `surfaceOp: { op: 'replace', startSeq, endSeq }` 一律被当成不存在 —— 回退
 * （`dsh-rewind`）遮蔽掉的整段历史照旧导出，压缩检查点、工具结果裁剪同样不生效。
 *
 * 会话列表渲染的是**当前 surface**（append / replace 依次折叠后的那串节点）。所以
 * 这里在 `readSession` 外套一层，把原始日志收窄成「当前 surface + 这些节点仍然
 * 需要的 log-only 事件」再交给原格式化器，输出因此与前端所见一致。
 *
 * 为什么改 `readSession` 而不自己注册路由：`/api/session.markdown` 已被
 * `dsh-session-log-export` 注册成精确 Fetch 路由，重复注册直接抛错；自己开一条
 * prefix 路由则要复制整条导出流水线（鉴权、HEAD、`Session file:` 路径、错误映射、
 * 以及 `formatSessionMarkdown` 那套排版），排版一漂移就和真实导出不一致。而
 * `readSession` 全仓只有这一个调用方（`dsh-session-log-export/lib/index.js:849`）。
 *
 * @module dsh-session-export-surface
 */

/** 插件名（行 id 与之一致）。 */
const name = 'session-export-surface';

/** 必须先有 sessionQuery 才能给它套壳。 */
const inject = ['sessionQuery'];

/** 压缩检查点的 `source.kind`：会话列表用一张检查点卡片呈现它。 */
const COMPACT_CHECKPOINT_KIND = 'compact-checkpoint';

/** 已经套过壳的标记，重复 apply 不叠加包装。 */
const INSTALLED = Symbol.for('dsh-session-export-surface.installed');

/**
 * 折叠日志，返回当前 surface 上的节点 seq（按 surface 顺序）。
 *
 * 与 `dsh-session` 的 `foldSurface` 同一套规则：`append` 追加到尾部；`replace` 按
 * **当前 surface 顺序**定位起止节点，用新节点整段替换。无 `surfaceOp` 的仅日志
 * 事件不产生节点。端点定位不到时当成追加 —— 宁可多留一个节点，也不静默截断。
 *
 * @param {readonly object[]} events - 按 seq 升序、seq 连续的完整事件数组。
 * @returns {number[]} 当前 surface 的节点 seq。
 */
function foldSurfaceNodes(events) {
  const nodes = [];
  for (const event of events) {
    const op = event.surfaceOp;
    if (op === undefined) continue;
    const start = op === 'append' ? -1 : nodes.indexOf(op.startSeq);
    const end = op === 'append' ? -1 : nodes.indexOf(op.endSeq);
    if (start < 0 || end < start) nodes.push(event.seq);
    else nodes.splice(start, end - start + 1, event.seq);
  }
  return nodes;
}

/**
 * 把一个 surface 节点转成「格式化器按前端呈现方式渲染」的副本。
 *
 * 格式化器对 `user/message` 只渲染 `source.kind === 'user'` 的人类消息：
 *
 * - 人类消息：原样，标记归一成 `append`（它已经在当前 surface 上）；
 * - 压缩检查点：会话列表用检查点卡片呈现，正文就是摘要，这里对齐成一条用户消息；
 * - 其他（回退标记、注入上下文……）：会话列表没有它们的呈现位置，返回 undefined
 *   丢弃 —— 回退标记被丢掉的直接后果，就是它遮蔽的整段历史也不再导出。
 *
 * @param {object} event - 当前 surface 上的事件。
 * @returns {object|undefined} 渲染用副本；undefined 表示这条不该出现在导出里。
 */
function surfaceCopy(event) {
  if (event.type === 'user/message') {
    const source = event.data?.source;
    if (source?.kind === COMPACT_CHECKPOINT_KIND) {
      return { ...event, surfaceOp: 'append', data: { ...event.data, source: { ...source, kind: 'user' } } };
    }
    if (source?.kind !== 'user') return undefined;
  }
  return { ...event, surfaceOp: 'append' };
}

/**
 * 把完整原始日志收窄成「当前 surface」。
 *
 * 保留：最新标题；至少有一个 surface 节点的轮次里的 `turn/start`、`turn/end`、
 * `tool/call` 与这些节点本身（标记归一成 `append`）。
 *
 * 丢弃：被替换遮蔽掉的节点；一个 surface 节点都不剩的整个轮次（连同它的
 * `tool/call`，否则会渲染出一串 `(no result recorded)` 的孤儿条目）；前端与
 * 格式化器都不看的 log-only 事件（`assistant/live-chunk`、`request/header` 等）。
 *
 * @param {readonly object[]} events - 完整原始事件数组。
 * @returns {object[]} 收窄后的事件数组，seq 顺序保持不变。
 */
function visibleEvents(events) {
  const surface = new Set(foldSurfaceNodes(events));
  const out = [];
  /** 正在收集的轮次；`nodes` 记录这轮有几个节点仍留在当前 surface 上。 */
  let turn;

  /** 收尾当前轮次：一个可见节点都没有就整轮丢弃。 */
  const closeTurn = () => {
    if (turn === undefined) return;
    if (turn.nodes > 0) out.push(...turn.events);
    turn = undefined;
  };

  for (const event of events) {
    if (event.type === 'session/title') {
      // 标题只用于文档开头，与位置无关，直接放行（轮次被丢弃也不该丢标题）。
      out.push(event);
      continue;
    }
    if (event.type === 'turn/start') {
      closeTurn();
      turn = { events: [event], nodes: 0 };
      continue;
    }
    if (event.type === 'turn/end') {
      if (turn === undefined) continue;
      turn.events.push(event);
      closeTurn();
      continue;
    }
    if (surface.has(event.seq)) {
      const copy = surfaceCopy(event);
      if (copy === undefined) continue;
      if (turn === undefined) out.push(copy);
      else {
        turn.events.push(copy);
        turn.nodes += 1;
      }
      continue;
    }
    // 仅日志事件里只有 tool/call 会进渲染，且只有它所在轮次仍然可见时才有意义。
    if (event.type === 'tool/call' && turn !== undefined) turn.events.push(event);
  }
  closeTurn();
  return out;
}

/**
 * 给 `sessionQuery.readSession` 套上「只返回当前 surface」的壳。
 *
 * @param {object} query - `sessionQuery` 服务实例。
 * @returns {(() => void)|undefined} 撤销函数；服务不合格或已经套过时返回 undefined。
 */
function installVisibleExport(query) {
  if (query === null || typeof query !== 'object') return undefined;
  if (typeof query.readSession !== 'function' || query[INSTALLED] === true) return undefined;
  const original = query.readSession;
  const define = (value) => Object.defineProperty(query, 'readSession', { configurable: true, writable: true, value });
  define(async function readSession(sessionId) {
    const snapshot = await original.call(this, sessionId);
    return { ...snapshot, events: visibleEvents(snapshot.events) };
  });
  Object.defineProperty(query, INSTALLED, { value: true, configurable: true });
  return () => {
    delete query[INSTALLED];
    define(original);
  };
}

/**
 * 挂载：`sessionQuery` 一就绪就套壳，卸载时还原。
 *
 * @param {object} ctx - 携带 `sessionQuery` 的宿主上下文。
 */
function apply(ctx) {
  ctx.effect(
    () => installVisibleExport(ctx.get('sessionQuery')),
    'session-export-surface: 复制会话为 Markdown 只导出当前 surface',
  );
}

module.exports = {
  name,
  inject,
  apply,
  foldSurfaceNodes,
  visibleEvents,
  installVisibleExport,
};

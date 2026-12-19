'use strict'

// reflect-command.js —— 会话复盘与自动压缩插件 (/reflect, /reflect_project, /reflect_global)
//
// 复盘产出会分流到两个作用域：
//   通用技能   -> $DSH_HOME/skills          （跨项目复用，dsh-skill-filesystem 的 user-dsh 根）
//   项目专属技能 -> <项目根>/.dsh/skills      （仅本项目，project-dsh 根）
// 项目根取「最近含 .git 的祖先目录」而非会话 cwd：技能发现以仓库根为准，
// cwd 常是仓库子目录，写进 cwd 会导致技能根本不被加载。
//
// 三条命令共用同一套提取标准与写作规则，差别只在「本轮允许写哪个作用域」：
//   /reflect          两个作用域都写
//   /reflect_project  只写项目级
//   /reflect_global   只写全局级
// 指令里绝不出现本轮不可写的作用域：只要列出来，模型就会顺手多写一份，
// 而这正是拆分命令要消除的行为。多数会话以项目事实为主，因此单作用域命令
// 必须允许「本轮什么都不写」——否则模型会为了填满作用域硬造一份技能。
//
// 当前项目目录就是 DSH 自己的 .dsh 目录时，不再区分“项目技能”和“通用技能”：
// 所有技能统一写到 .dsh/skills。判断看的是插件解析出的当前项目目录，
// 不是会话的 cwd，所以在 .dsh 的子目录里打开会话也能识别。
// 此时 /reflect、/reflect_project、/reflect_global 提交同一份提示词，
// 都只写 .dsh/skills，不会生成 .dsh/.dsh/skills。
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')

/**
 * 解析项目根目录：向上取最近的含 .git 的祖先目录。
 * @param cwd - 会话工作目录。
 * @returns 项目根绝对路径；cwd 无效时返回空串。
 */
function resolveProjectRoot(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) return ''
  const base = path.resolve(cwd)
  let current = base
  for (; ;) {
    if (fs.existsSync(path.join(current, '.git'))) return current
    const parent = path.dirname(current)
    if (parent === current) return base
    current = parent
  }
}

/** 判断两个路径是否指向同一目录（Windows 路径不区分大小写）。 */
function samePath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a === '' || b === '') return false
  const normalize = (value) => {
    const resolved = path.resolve(value)
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  return normalize(a) === normalize(b)
}

/** 列出目录下已存在的技能名（`<name>/SKILL.md` 与扁平 `<name>.md` 两种形态）。 */
function listSkills(dir) {
  const names = []
  try {
    if (!fs.existsSync(dir)) return names
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (fs.existsSync(path.join(dir, entry.name, 'SKILL.md'))) names.push(entry.name)
      } else if (entry.name.endsWith('.md')) {
        names.push(entry.name.replace(/\.md$/, ''))
      }
    }
  } catch (err) { }
  return names
}

/** 把技能名列表渲染成指令里的一小段缩进清单。 */
function describe(names) {
  return names.length > 0 ? names.map((name) => `  - ${name}`).join('\n') : `  (none yet)`
}

const GLOBAL_CRITERION =
  'Keep only lessons that stay true and actionable in an unrelated repository: language/tool behavior, failure modes, debugging or verification procedures, stable user collaboration preferences, and general architecture or naming principles.'

const PROJECT_CRITERION =
  "Keep only lessons that depend on this project's concrete facts: directory layout, module/file responsibilities, internal interface contracts, business rules, exact dependency/version combinations, or this project's build/run procedure."

const DSH_HOME_CRITERION =
  'Keep only lessons that stay durable and useful for future work in DSH itself: its configuration, plugins, profiles, skills, maintenance/verification procedures, and stable workflow or collaboration preferences.'

/**
 * 项目作用域是否根本不存在：无工作目录，或项目根与全局技能目录重合。
 * 此时 /reflect 只剩一个作用域，指令必须按单作用域措辞，否则它会点名一个
 * 不存在的项目目录、或指使模型去写它算不出来的路径。
 */
function isFolded(scope, dirs) {
  return scope === 'both' && dirs.project === ''
}

/**
 * 生成作用域段落：只描述本轮可写的作用域，并点名另一个作用域归属哪条命令。
 * @param scope - 'both' | 'project' | 'global'。
 * @param dirs - 本轮作用域目录，不涉及的为 ''。
 * @returns 指令中的作用域段落。
 */
function scopeSection(scope, dirs) {
  if (dirs.dshHome === true) {
    return [
      `## Scope — DSH skills (single directory)`,
      ``,
      `- Directory: \`${dirs.global}\``,
      `- Rule: ${DSH_HOME_CRITERION}`,
      `- Do not split lessons into general vs. project-specific scopes; write everything to this directory.`,
    ].join('\n')
  }
  if (scope === 'global' || isFolded(scope, dirs)) {
    return [
      `## Scope — General only`,
      ``,
      `- Directory: \`${dirs.global}\``,
      `- Rule: ${GLOBAL_CRITERION}`,
      scope === 'global'
        ? `- **Write NO project-specific skill**, even if the conversation is mostly project work (those belong to \`/reflect_project\`).`
        : `- **No separate project scope exists** (no workspace directory, or the project root coincides with the global skills directory). General skills are the only writable scope.`,
    ].join('\n')
  }
  if (scope === 'project') {
    return [
      `## Scope — Project-specific only`,
      ``,
      `- Directory: \`${dirs.project}\``,
      `- Rule: ${PROJECT_CRITERION}`,
      `- **Write NO general skill**, even if a reusable lesson appeared (those belong to \`/reflect_global\`).`,
    ].join('\n')
  }
  return [
    `## Scope — Two directories (classify every lesson)`,
    ``,
    `1. **General (cross-project)**: \`${dirs.global}\``,
    `   ${GLOBAL_CRITERION}`,
    `2. **Project-specific (this repo only)**: \`${dirs.project}\``,
    `   ${PROJECT_CRITERION}`,
    ``,
    `Never generalize a project fact into a general skill, and never bury a general rule inside a project skill.`,
  ].join('\n')
}

/**
 * 生成准入门槛段落。单作用域命令必须显式允许空结果，
 * 否则「本轮只写这一处」会被读成「本轮必须写出点什么」。
 * @param scope - 'both' | 'project' | 'global'。
 * @returns 指令中的准入段落。
 */
function admissionSection(scope, dirs) {
  if (dirs.dshHome === true) {
    return [
      `## Admission Test`,
      ``,
      `For each candidate, ask: **would this still help a future session working in DSH?**`,
      `- Yes → keep it.`,
      `- No, or a one-off detail → skip it.`,
      `- Returning zero skills is a valid outcome. Never manufacture a skill to fill the directory.`,
    ].join('\n')
  }
  if (scope === 'global' || isFolded(scope, dirs)) {
    return [
      `## Admission Test`,
      ``,
      `For each candidate, ask: **would this stay correct and actionable in an unrelated repo, with all references to this project removed?**`,
      `- Yes → write it here.`,
      `- Needs this repo's code or context → **skip it.** Do not abstract it to force a fit.`,
      `- Returning zero skills is a valid outcome (most sessions are project-heavy). If nothing passes, say so plainly and stop.`,
    ].join('\n')
  }
  if (scope === 'project') {
    return [
      `## Admission Test`,
      ``,
      `For each candidate, ask: **does this rely on this project's concrete paths, modules, contracts, dependencies, or build/run steps?**`,
      `- Yes → write it here.`,
      `- Stays true in an unrelated repo → **skip it.** Do not disguise it as a project fact.`,
      `- Returning zero skills is a valid outcome. If nothing passes, say so plainly and stop.`,
    ].join('\n')
  }
  return [
    `## Classification & Admission Rule`,
    ``,
    `For each candidate, ask: **would this stay correct in an unrelated repo?**`,
    `- Yes, once project references are removed → **general**.`,
    `- Only with this repo's code or context → **project-specific**.`,
    `- Genuinely two distinct layers → write one trimmed entry in each scope; never copy identical text into both.`,
    `- **When in doubt, pick project-specific.** Over-generalized skills mislead other repos; project-specific ones at worst go unused.`,
    `- If a scope has no qualifying lesson, leave it empty and report that plainly.`,
  ].join('\n')
}

/** 生成「已存在的技能」段落，只列本轮可写的作用域。 */
function existingSection(dirs, existing) {
  const lines = [`## Existing Skills (extend, do not duplicate)`, ``]
  if (dirs.global !== '') {
    lines.push(`${dirs.dshHome === true ? 'DSH skills' : 'General skills'} (\`${dirs.global}\`):`, describe(existing.global), ``)
  }
  if (dirs.project !== '') {
    lines.push(`Project skills (\`${dirs.project}\`):`, describe(existing.project), ``)
  }
  lines.push(`If a lesson belongs inside an existing skill, \`read\` it and merge via \`edit\` instead of creating a parallel file.`)
  return lines.join('\n')
}

/**
 * 组装复盘指令。
 * @param scope - 'both' | 'project' | 'global'。
 * @param dirs - 本轮作用域目录，不涉及的为 ''。
 * @param existing - 各作用域已存在的技能名。
 * @param compaction - 是否挂载了压缩后端，决定是否要求以 /compaction 收尾。
 * @returns 完整的复盘指令文本。
 */
function buildPrompt(scope, dirs, existing, compaction) {
  const skillDir = dirs.project !== '' && scope !== 'global' ? dirs.project : dirs.global
  const skillPathLine = dirs.global !== '' && dirs.project !== ''
    ? `Path: \`<general or project directory above>/<skill-name>/SKILL.md\``
    : `Path: \`${skillDir}/<skill-name>/SKILL.md\``

  const sections = [
    [
      `# Session Retrospective — Extract Skills`,
      ``,
      `Review the **entire conversation above** and persist durable engineering lessons into DSH skills using the filesystem tools (\`read\`, \`write\`, \`edit\`). Nothing is kept unless it is written to disk.`,
    ].join('\n'),

    scopeSection(scope, dirs),

    admissionSection(scope, dirs),

    [
      `## What to Extract (priority order)`,
      ``,
      `1. Mistakes made and their root causes — especially corrections from the user.`,
      `2. Rules the user stated or enforced: tool usage, output format, workflow order, prohibitions.`,
      `3. Non-obvious facts about this environment, toolchain, or codebase that required effort to verify.`,
      `4. Repeatable procedures that worked.`,
      ``,
      `**Skip:** facts obvious from reading the code, transient status, unverified guesses, and one-off details with no future value.`,
    ].join('\n'),

    existingSection(dirs, existing),

    [
      `## SKILL.md Format`,
      ``,
      skillPathLine,
      ``,
      `\`\`\`markdown`,
      `---`,
      `name: <kebab-case-skill-name>`,
      `description: <one sentence: what this covers and why it matters>`,
      `whenToUse: <optional: concrete trigger condition for reading this skill>`,
      `---`,
      ``,
      `# <Title>`,
      ``,
      `<actionable rule, why it holds, exact steps/commands, and the failure it prevents>`,
      `\`\`\``,
      ...(dirs.project === ''
        ? []
        : [``, `For every **project-specific** skill, \`description\` must explicitly state that it applies to this project only.`]),
    ].join('\n'),

    [
      `## Writing Rules`,
      ``,
      `- **English only:** write every skill file (frontmatter \`name\`, \`description\`, \`whenToUse\`, and the entire body) in English, regardless of the conversation language. Preserve exact commands, paths, versions, and error strings verbatim.`,
      `- **Grounded only:** record only facts, commands, paths, versions, and error strings that actually appeared in this conversation or tool output. Never fabricate or extrapolate.`,
      `- **Dense & cohesive:** one skill per coherent topic; merge related lessons rather than fragmenting them.`,
      `- **Rule over narrative:** state the fact and its consequence, not the story of discovering it.`,
      `- **Falsifiable:** keep only rules a reader could actually violate. Cut filler and conversation recaps.`,
    ].join('\n'),

    [
      `## Output Report`,
      ``,
      dirs.dshHome === true
        ? `Briefly list which skills you created or updated in the DSH skills directory (or state plainly that nothing qualified), plus the single most important lesson from this session.`
        : `Briefly list which skills you created or updated per scope (or state plainly which scope yielded nothing), plus the single most important lesson from this session.`,
    ].join('\n'),

    ...(compaction
      ? [[
        `## Mandatory Final Action`,
        ``,
        `After all skill writes/edits are finished — or after determining that nothing qualifies this round — your **very last action** must be a single tool call that outputs \`/compaction\` (e.g. \`echo /compaction\` or \`Write-Output '/compaction'\`).`,
        `Do NOT emit \`/compaction\` before all disk writes are complete.`,
      ].join('\n')]
      : []),
  ]

  return sections.join('\n\n')
}

/** 三条命令的唯一差异：本轮允许写哪个作用域。 */
const COMMANDS = [
  {
    name: 'reflect',
    scope: 'both',
    description: '复盘当前会话提取 Skill (SKILL.md)，按通用/项目专属分流沉淀，并在复盘后自动压缩历史上下文',
    summary: '已触发 /reflect (通用 + 项目专属技能分流沉淀)',
  },
  {
    name: 'reflect_project',
    scope: 'project',
    description: '复盘当前会话，仅沉淀项目专属技能 (SKILL.md)，复盘后自动压缩历史上下文',
    summary: '已触发 /reflect_project (仅项目专属技能)',
  },
  {
    name: 'reflect_global',
    scope: 'global',
    description: '复盘当前会话，仅沉淀通用技能 (SKILL.md)；没有值得沉淀的通用经验时会如实说明，复盘后自动压缩历史上下文',
    summary: '已触发 /reflect_global (仅通用技能)',
  },
]

module.exports = {
  name: 'command-reflect',
  inject: ['commands'],

  apply(ctx) {
    const commands = ctx.get('commands')
    if (!commands) return

    const pendingCompaction = new Map()

    function extractToolResultText(event) {
      const content = event.data?.message?.content
      if (!Array.isArray(content)) return ''
      let text = ''
      for (const item of content) {
        // v4 起消息内容块是扁平的（ToolResultMessage.content 直接就是 ContentBlock[]），
        // 早期版本才会套一层 { type: 'tool-result', content: [...] }。两种形态都要认。
        const blocks = Array.isArray(item.content) ? item.content : [item]
        for (const block of blocks) {
          if (block && block.type === 'text' && typeof block.text === 'string') {
            text += block.text + ' '
          }
        }
      }
      return text
    }

    function extractToolCallText(event) {
      const args = event.data?.arguments
      return typeof args === 'string' ? args : ''
    }

    function extractAssistantText(event) {
      const content = event.data?.message?.content
      if (!Array.isArray(content)) return ''
      let text = ''
      for (const block of content) {
        if (block.type === 'text' && typeof block.text === 'string') {
          text += block.text + ' '
        }
      }
      return text
    }

    function resolveCompaction(agent) {
      const candidates = [
        ctx.get('compaction'),
        agent && agent.ctx ? agent.ctx.get('compaction') : undefined,
      ]
      const presets = ctx.get('agentPresets')
      if (presets && typeof presets.serviceFor === 'function' && agent) {
        candidates.push(presets.serviceFor(agent, 'compaction'))
      }
      return candidates.find((it) => it && typeof it.compactNow === 'function')
    }

    // 压缩总时长上限：压缩会发一次真实的模型请求，输入可达数 MB。
    // 没有上限时，请求一旦悬挂，runMaintenance 的 finally 永不执行，
    // agent 会永久停在维护相位 —— 后续输入全被 latch 住，
    // Web 端表现为「刷新不动、切会话持续加载」。这是必须兜底的根因。
    const COMPACTION_TIMEOUT_MS = 5 * 60 * 1000

    /**
     * 等待 agent 真正静止（既无活动回合，也不在维护中）。
     *
     * 判据用公开的 `agent.whenIdle()`：它等到 activityDone 链收敛，而维护任务
     * 同样会占据 activityDone，所以「真空闲」与「正在维护」都能区分——这正是
     * `agent.status` 做不到的（该 getter 把 maintenance 相位也报成 'idle'）。
     * `agent.phase` 是 agent-loop 的内部实现，不是公开 API，不得依赖。
     *
     * 本函数在 compactNow 之前调用，不在维护任务内部，因此不会触发
     * 「runMaintenance 把 activityDone 设成本次维护 promise」导致的自我死锁；
     * 死锁只在维护内部调用 whenIdle 时才会发生。
     * @param {object} agent - 目标 agent。
     * @param {number} deadline - 等待截止时间戳（毫秒）。
     * @returns {Promise<boolean>} 是否等到静止。
     */
    async function waitForIdle(agent, deadline) {
      if (typeof agent.whenIdle !== 'function') return true
      const remaining = deadline - Date.now()
      if (remaining <= 0) return false
      let timer
      try {
        return await Promise.race([
          agent.whenIdle().then(() => true),
          new Promise((resolve) => { timer = setTimeout(() => resolve(false), remaining) }),
        ])
      } finally {
        clearTimeout(timer)
      }
    }

    async function triggerCompaction(task) {
      const { agent, commandId } = task
      console.log('[reflect-command] 检测到模型输出的 /compaction 信号，等待回合收尾后执行压缩...')

      // 不在此处 await：本函数由 session/event 观察者调用，而压缩要等当前回合
      // 完全结束（相位回到 idle）才可能成功。setTimeout 让出当前调用栈，
      // 避免与 turn/end 的收尾路径相互阻塞。
      setTimeout(async () => {
        const deadline = Date.now() + COMPACTION_TIMEOUT_MS
        try {
          const compaction = resolveCompaction(agent)
          if (!compaction) {
            console.warn('[reflect-command] 当前会话未提供 compaction 服务，跳过复盘后的自动压缩。')
            return
          }

          const idle = await waitForIdle(agent, deadline)
          if (!idle) {
            console.warn('[reflect-command] 等待 agent 空闲超时，本次跳过自动压缩（会话未受影响）。')
            return
          }

          // 让 turn/end 的收尾（含持久化）先落地，再进入维护相位。
          await new Promise((resolve) => setTimeout(resolve, 300))

          // 超时与取消合成同一个信号：无论哪边先触发，compactNow 都会被中断，
          // runMaintenance 的 finally 得以执行，相位必定回到 idle。
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(new Error('reflect compaction timeout')), Math.max(0, deadline - Date.now()))
          try {
            const result = await compaction.compactNow(agent, controller.signal, commandId)
            if (result) {
              console.log(`[reflect-command] 自动压缩完成: 折叠 ${result.shadowedSeqs.length} 条历史 (~${result.shadowedTokenCount} tokens)`)
            } else {
              console.log('[reflect-command] 自动压缩完成（当前无可折叠历史）')
            }
          } finally {
            clearTimeout(timer)
          }
        } catch (err) {
          // 压缩失败绝不能影响会话可用性：只记录，不上抛。
          console.warn('[reflect-command] 自动压缩异常:', err instanceof Error ? err.message : String(err))
        }
      }, 100)
    }

    function isCompactionSignal(text) {
      if (typeof text !== 'string') return false
      const lower = text.toLowerCase()
      return lower.includes('/compaction') || lower.includes('/compation')
    }

    // 触发时机：模型通过工具输出 /compaction 只是「请求压缩」的意图，
    // 此刻回合仍在运行，而 runMaintenance 要求相位为 idle，立即调用必然被拒。
    // 因此这里只登记意图，等 turn/end 落地后再真正启动压缩。
    ctx.on('session/event', async (session, event) => {
      const task = pendingCompaction.get(session)
      if (!task) return

      let matched = false
      if (event.type === 'tool/result') {
        const text = extractToolResultText(event)
        if (isCompactionSignal(text)) matched = true
      } else if (event.type === 'tool/call') {
        const text = extractToolCallText(event)
        if (isCompactionSignal(text)) matched = true
      } else if (event.type === 'assistant/message') {
        const text = extractAssistantText(event)
        if (isCompactionSignal(text)) matched = true
      }

      if (matched) {
        task.requested = true
        return
      }

      // 回合真正结束后才动手；reason.kind === 'completed' 之外（interrupted /
      // aborted / error）同样收尾，因为相位此时也已回到 idle，压缩仍可进行。
      if (event.type === 'turn/end') {
        if (task.requested === true) {
          pendingCompaction.delete(session)
          void triggerCompaction(task)
        } else {
          // 模型始终没有输出 /compaction：本回合不带压缩意图，清理登记，
          // 避免 pendingCompaction 随会话累积。
          pendingCompaction.delete(session)
        }
      }
    })

    for (const { name, scope, description, summary } of COMMANDS) {
      commands.register({
        name,
        description,
        handler: async ({ agent, commandId }) => {
          if (!agent || !agent.session) {
            return { kind: 'error', text: '无法获取当前会话的 Agent 实例。' }
          }

          const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
          const globalSkillsDir = path.join(dshHome, 'skills')
          const cwd = agent.session.header?.cwd
          // 比较当前项目目录，不是比较会话 cwd：在 .dsh 的子目录里打开会话也要识别。
          const projectRoot = resolveProjectRoot(cwd)
          const isDshHome = samePath(projectRoot, dshHome)
          // 在 .dsh 下，三个命令不再按各自的作用域处理，统一走同一套提示词。
          const effectiveScope = isDshHome ? 'both' : scope
          // 是的话只写 .dsh/skills，不能去写 .dsh/.dsh/skills。
          // 解析出的项目目录如果正好就是技能目录，也只保留一份，避免同一份技能写两遍。
          const candidate = projectRoot === '' || isDshHome ? '' : path.join(projectRoot, '.dsh', 'skills')
          const projectSkillsDir = candidate === globalSkillsDir ? '' : candidate

          // 没有单独的项目技能目录时，/reflect_project 直接报错，不要偷偷改写到全局。
          if (effectiveScope === 'project' && projectSkillsDir === '') {
            return {
              kind: 'error',
              text: projectRoot === ''
                ? '当前会话未设置工作目录，无法定位项目级技能目录。'
                : `项目根与家目录重合，项目级技能目录与全局技能目录同为 ${globalSkillsDir}，没有独立的项目作用域可写。`,
            }
          }

          const dirs = {
            global: effectiveScope === 'project' ? '' : globalSkillsDir,
            project: effectiveScope === 'global' ? '' : projectSkillsDir,
            dshHome: isDshHome,
          }

          for (const dir of [dirs.global, dirs.project]) {
            if (dir === '') continue
            try {
              if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
            } catch (err) { }
          }

          const existing = {
            global: dirs.global === '' ? [] : listSkills(dirs.global),
            project: dirs.project === '' ? [] : listSkills(dirs.project),
          }

          const compaction = resolveCompaction(agent)
          const prompt = buildPrompt(effectiveScope, dirs, existing, Boolean(compaction))
          const effectiveSummary = isDshHome
            ? `已触发 /${name} (DSH 目录：不区分项目与通用，统一沉淀到技能目录)`
            : summary

          if (compaction) {
            pendingCompaction.set(agent.session, { agent, commandId })
          }

          try {
            agent.steer({
              id: `reflect:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`,
              role: 'user',
              content: [{ type: 'text', text: prompt }],
              source: { kind: 'plugin:command-reflect', form: 'notice', summary: effectiveSummary },
            })
          } catch (error) {
            pendingCompaction.delete(agent.session)
            return {
              kind: 'error',
              text: `无法启动复盘轮次：${error instanceof Error ? error.message : String(error)}`,
            }
          }

          const scopeLines = isDshHome
            ? `- 技能目录：${dirs.global}`
            : [
              dirs.global === '' ? '' : `- 通用技能：${dirs.global}`,
              dirs.project === '' ? '' : `- 项目专属技能：${dirs.project}`,
            ].filter(Boolean).join('\n')

          const singleScopeNote = isDshHome
            ? '\n当前位于 DSH 配置目录：DSH 本身不区分项目技能与通用技能，本轮统一写入上述技能目录。'
            : scope === 'both'
              ? ''
              : '\n本轮只写一个作用域：若该作用域确实没有值得沉淀的经验，模型会如实说明，不会强行生成一份。'

          const compactNote = compaction
            ? '技能全部落盘后，模型会通过工具输出 /compaction，系统随即启动上下文压缩总结。'
            : '注意：当前 Agent 预设未挂载压缩后端，本次不会自动压缩上下文。'

          return {
            kind: 'success',
            text: `已触发【复盘${compaction ? ' + 压缩' : ''}】流程：模型正在回顾会话历史，把经验写入${isDshHome ? 'DSH 技能目录' : '本轮作用域'}：\n${scopeLines}\n${compactNote}${singleScopeNote}`,
          }
        },
      })
    }
  },
}
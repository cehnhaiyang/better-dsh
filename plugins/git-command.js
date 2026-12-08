'use strict'

// git-command.js —— 用户手动触发的提交 / 推送 / 首次推送命令 (/git)
//
// 为什么是斜杠命令而不是模型工具：提交与推送是对用户仓库的写操作，「什么时候提交、
// 什么时候推送、推到哪个仓库」属于用户的判断。作为工具时，模型可以自行决定把当前
// 工作区提交并推到远端；作为命令后，只有用户在输入框里敲 /git 才会发生，模型既看不到
// 也调不到它。
//
// 参数只有一个词，四选一：
//   c        提交       git add -A → git commit -m <常量>
//   p        推送       git push -u origin HEAD
//   c&p      提交后推送
//   <仓库>   初始化并首次推送（见下）
// 命令、参数与提交信息都是本文件的常量，用户输入只在这几条写死的序列里挑一条，
// 既改不了命令，也拼不进任何东西。
//
// <仓库> 的形式（前缀可省，取 /git 之后的全部非空白内容）：
//   https://github.com/cehnhaiyang/play
//   http://github.com/cehnhaiyang/play
//   github.com/cehnhaiyang/play
//   cehnhaiyang/play                        ← 省略 https://github.com/
//   git@github.com:cehnhaiyang/play.git     ← 粘贴 SSH 地址也认
// 参数既不是 c / p / c&p，就走这条分支；解析不出 owner/repo 时给用法，绝不猜。
// 解析后重新拼成规范的 `https://<host>/<owner>/<repo>.git`（SSH 形式拼回 SSH），
// 因此输入的斜杠数量、`.git` 后缀、多余空格都不影响结果。
//
// 为什么首次推送是 init → add → commit → remote → push 这一串：
//   · 目标仓库是「已存在的空仓库」，本地目录往往还不是 git 仓库 → 先 init；
//   · 空仓库没有可推的东西 → 必须先有提交；工作区本来就没有改动时 commit 会报
//     「nothing to commit」，这不是失败，跳过它继续推已有提交；
//   · 远端名固定 origin；已存在同名远端就 set-url 改成给定地址（用户明确给了目标，
//     覆盖是意图而不是意外），并把这一步回显出来；
//   · 推送用 `HEAD`，所以当前分支叫什么都能推。
//
// 为什么 `git init` 不带 `-b main`：分支名是用户的 git 配置（init.defaultBranch），
// 本命令不改它。空仓库首次推上去的分支会被平台设为默认分支，所以 master / main 都
// 不会有副作用；真正会出问题的是「远端已有提交」，见下。
//
// 为什么先查仓库根：`git add -A` / `commit` / `push` 都在 cwd 里跑，而 git 会向上找
// 仓库——cwd 若只是某个更大仓库的子目录（典型：项目目录恰好落在一个已受版本控制的
// 父目录里），这一串会作用在那个父仓库上，于是「推送这个项目」变成了「把父仓库整个
// 推上去」。因此先 `rev-parse --show-toplevel`：根不等于 cwd 就拒绝，并告诉用户根在
// 哪里。cwd 本身就是根，或压根不是仓库，才继续。
//
// 远端已有提交时 push 会被拒（non-fast-forward）。这不是需要用户判断的岔路：命令的
// 目标就是「把这个工作区推上去」，所以它自己收尾——fetch → 合并远端历史 → 重推（见
// reconcileRejectedPush）。真有冲突时再用「冲突以本地为准」（-X ours）合并一次：远端
// 的提交仍留在历史里可回溯，工作区内容仍是用户的。只有合并本身也失败，才把 git 的
// 原话报出来。
//
// 为什么提交是两步而不是一步 `git commit -a`：`-a` 只覆盖【已跟踪】文件的改动，新建
// 的文件不在其中，而「提交所有更改」必须包含它们。因此先 `add -A` 暂存全部改动
// （新文件、修改、删除），再 commit。
//
// 为什么推送写死成 `push -u origin HEAD` 而不是裸 `push`：裸 `push` 依赖当前分支已有
// upstream，新分支上会直接失败，而本命令没有命令行可补救。`origin HEAD` 表示「把当前
// 分支推到远端同名分支」，首次推送也能一次成功；`-u` 顺手设好 upstream，之后用户在
// 终端里裸 `git push` 也照样能用。远端名固定为 origin：仓库若用了别的远端名，git 自己
// 的报错会原样返回。
//
// 失败即止：序列里任何一步失败（起不来子进程、非零退出、超时）都不再执行后面的步骤
// ——没暂存完整的提交、没提交成功的推送，再跑一次只会把同一条错误重复一遍。由此带来
// 一个副作用：工作区干净时 c&p 会停在 commit 的「nothing to commit」，此时敲 /git p
// 就能直接推送（正文末尾也会给出这句提示）。
const { spawn } = require('node:child_process')

/** 单次执行的超时预算：提交可能触发 pre-commit 钩子（格式化、测试），推送可能很慢。 */
const TIMEOUT_MS = 300000
/** 单段输出的字符上限：git 正常输出远小于此，超限只可能是异常情形。 */
const MAX_OUTPUT_CHARS = 262144
/** 写死的提交信息：用户与模型都无法指定。 */
const COMMIT_MESSAGE = '更新'
/** 初始化分支的提交信息：与日常提交区分开，方便日后回溯「这个仓库是怎么来的」。 */
const INIT_COMMIT_MESSAGE = '初始化'
/** 写死的暂存参数：-A 覆盖新文件、修改与删除，即「所有更改」。 */
const GIT_ADD_ARGS = ['add', '-A']
/** 写死的提交参数：-m 让 git 不打开编辑器。 */
const GIT_COMMIT_ARGS = ['commit', '-m', COMMIT_MESSAGE]
/** 写死的推送参数。 */
const GIT_PUSH_ARGS = ['push', '-u', 'origin', 'HEAD']
/**
 * 探测当前目录在哪个仓库里。
 *
 * 用 `--show-toplevel` 而不是 `--git-dir`：后者只回答「是不是仓库」，前者连「仓库根在
 * 哪里」一起给出，而首次推送必须知道这个——当前目录若只是某个更大仓库的子目录，推上去
 * 的会是整个大仓库（见下面 runInitPush 的 not-root 分支）。不是仓库时退出码非零。
 */
const GIT_PROBE_ARGS = ['rev-parse', '--show-toplevel']
/** 写死的初始化参数。 */
const GIT_INIT_ARGS = ['init']

/** 三个日常动作各自的命令序列；键就是参数词。 */
const STEP_SEQUENCES = {
  c: [GIT_ADD_ARGS, GIT_COMMIT_ARGS],
  p: [GIT_PUSH_ARGS],
  'c&p': [GIT_ADD_ARGS, GIT_COMMIT_ARGS, GIT_PUSH_ARGS],
}

/** 输入词 → 动作。commit / push / cp 只是照顾手速的别名，语义与三个主参数一致。 */
const INPUT_ACTIONS = new Map([
  ['c', 'c'],
  ['commit', 'c'],
  ['p', 'p'],
  ['push', 'p'],
  ['c&p', 'c&p'],
  ['cp', 'c&p'],
])

/** 省略前缀时的默认托管站点。 */
const DEFAULT_HOST = 'github.com'
/** owner / repo 允许的字符集：既是 GitHub 的合法集，也顺带堵死参数注入。 */
const NAME_PATTERN = /^[A-Za-z0-9._-]+$/
/** git 判断「没有可提交的改动」的措辞（英文与常见本地化）。 */
const NOTHING_TO_COMMIT = /nothing to commit|no changes added to commit|无文件要提交|工作区干净|没有要提交/
/** git 判断「origin 已存在」的措辞。 */
const REMOTE_EXISTS = /already exists|已存在/
/** git 判断「远端有本地没有的提交」的措辞。 */
const PUSH_REJECTED = /non-fast-forward|fetch first|\[rejected\]|behind its remote|would be overwritten|failed to push some refs/i

const USAGE = '用法：/git c（提交）· /git p（推送）· /git c&p（提交并推送）· /git <owner>/<repo>（初始化并首次推送）'

/**
 * 把用户给的仓库坐标解析成规范的远端地址。
 *
 * 只做纯字符串判断，不访问网络：`/git` 的目标必须是用户已经建好的仓库，本命令不去
 * 猜它存不存在（猜错的表现是推送到一个 404 上，git 自己会报清楚）。
 *
 * @param {string} raw - `/git` 之后的原始参数。
 * @returns {{ok: true, host: string, owner: string, repo: string, remoteUrl: string}
 *   | {ok: false, reason: string}} 解析结果。
 */
function parseRepoSpec(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text.length === 0) return { ok: false, reason: '缺少仓库参数' }

  let ssh = false
  let host = DEFAULT_HOST
  let rest = text

  const sshMatch = /^git@([^:/\s]+):(.+)$/.exec(text)
  if (sshMatch !== null) {
    ssh = true
    host = sshMatch[1]
    rest = sshMatch[2]
  } else {
    rest = text.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, '')
  }

  const segments = rest.split('/').filter((segment) => segment.length > 0)
  // 两段 = owner/repo（省略前缀）；三段 = host/owner/repo。别的形状一律拒绝，
  // 而不是尽力猜一个——猜错就是把用户的项目推到一个不存在的地址上。
  if (segments.length === 3 && !ssh) {
    host = segments[0]
    segments.shift()
  }
  if (segments.length !== 2) {
    return { ok: false, reason: `无法从「${text}」解析出 owner/repo（形如 cehnhaiyang/play）` }
  }

  const owner = segments[0]
  const repo = segments[1].replace(/\.git$/i, '')
  for (const part of [host, owner, repo]) {
    // 首字符为 - 的段会被 git 当成选项，`.` / `..` 会被当成路径跳转，都直接拒绝。
    if (!NAME_PATTERN.test(part) || part.startsWith('-') || part === '.' || part === '..') {
      return { ok: false, reason: `「${part}」不是合法的仓库坐标（只允许字母、数字、. _ -）` }
    }
  }

  return {
    ok: true,
    host,
    owner,
    repo,
    remoteUrl: ssh ? `git@${host}:${owner}/${repo}.git` : `https://${host}/${owner}/${repo}.git`,
  }
}

/**
 * 起一个 git 子进程，把输出收成 { stdout, stderr, exitCode, timedOut, spawnError }。
 *
 * git 在 Windows 上是可直接执行的 git.exe，无需借 cmd.exe；参数以数组交给 spawn
 * （shell: false），提交信息里的空格不会被任何解释器处理。
 * @param {string} root - 会话工作区根目录，作为 cwd。
 * @param {string[]} args - 写死的 git 参数。
 * @returns {Promise<object>} 见上。
 */
function runGit(root, args) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn('git', args, { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      resolve({ stdout: '', stderr: '', exitCode: null, timedOut: false, spawnError: error.message })
      return
    }

    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false

    const append = (current, chunk) => {
      if (current.length >= MAX_OUTPUT_CHARS) return current
      return (current + chunk).slice(0, MAX_OUTPUT_CHARS)
    }

    const timer = setTimeout(() => {
      if (settled) return
      timedOut = true
      child.kill()
    }, TIMEOUT_MS)

    child.stdout.on('data', (chunk) => { stdout = append(stdout, chunk.toString('utf8')) })
    child.stderr.on('data', (chunk) => { stderr = append(stderr, chunk.toString('utf8')) })

    const finish = (exitCode, spawnError) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ stdout, stderr, exitCode, timedOut, spawnError })
    }

    child.on('error', (error) => finish(null, error.message))
    child.on('close', (code) => finish(code, null))
  })
}

/** 单条命令失败与否：起不来子进程、超时、非零退出都算失败。 */
function isFailure(result) {
  return result.spawnError !== null || result.timedOut || result.exitCode !== 0
}

/** stdout 与 stderr 拼在一起做措辞判断（git 把同一类错误写在哪一路并不稳定）。 */
function textOf(result) {
  return `${result.stdout}${result.stderr}`
}

/**
 * 规范化路径用于比较：git 在 Windows 上回正斜杠，会话头里的 cwd 是反斜杠，
 * 盘符大小写也不稳定。只做「同一台机器上同一个目录」这一件事，不做 realpath。
 * @param {string} value - 路径。
 * @returns {string} 可比较的形式。
 */
function normalizePath(value) {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * 按顺序执行一串命令，遇到第一个失败就停。
 * @param {string} root - 会话工作区根目录。
 * @param {string[][]} argsList - 本次动作的命令序列。
 * @returns {Promise<Array<{args: string[], result: object}>>} 已执行的命令及其结果。
 */
async function runSequence(root, argsList) {
  const runs = []
  for (const args of argsList) {
    const result = await runGit(root, args)
    runs.push({ args, result })
    if (result.spawnError !== null || result.exitCode !== 0) break
  }
  return runs
}

/**
 * 初始化并首次推送：init（按需）→ add -A → commit → remote → push。
 *
 * 「nothing to commit」与「origin 已存在」都不算失败：前者说明内容已经在历史里，后者
 * 说明仓库配过远端。两者都只是让序列往前走一步的理由，因此这里显式吞掉它们并把事实
 * 记进返回值，由调用方写进正文。
 *
 * @param {string} root - 会话工作区根目录。
 * @param {{remoteUrl: string}} spec - parseRepoSpec 的结果。
 * @returns {Promise<object>} { runs, outcome, at, fresh, nothingToCommit, remoteReplaced }。
 */
async function runInitPush(root, spec) {
  const runs = []
  const step = async (args) => {
    const result = await runGit(root, args)
    runs.push({ args, result })
    return result
  }

  // 探测不渲染：它只回答「要不要 init」和「仓库根在哪」，不是用户要看的一步。
  const probe = await runGit(root, GIT_PROBE_ARGS)
  if (probe.spawnError !== null) return { runs, outcome: 'spawn', at: 'probe', detail: probe.spawnError }
  const toplevel = probe.exitCode === 0 ? probe.stdout.trim() : ''
  // 当前目录在某个仓库的子目录里：推上去的会是整个仓库，几乎肯定不是用户想要的，
  // 因此拒绝而不是猜。想把它当成独立项目，就先在它自己的目录里 git init。
  if (toplevel !== '' && normalizePath(toplevel) !== normalizePath(root)) {
    return { runs, outcome: 'not-root', at: 'probe', toplevel }
  }
  const fresh = toplevel === ''
  if (fresh) {
    const init = await step(GIT_INIT_ARGS)
    if (isFailure(init)) return { runs, outcome: 'failed', at: 'init', fresh }
  }

  const add = await step(GIT_ADD_ARGS)
  if (isFailure(add)) return { runs, outcome: 'failed', at: 'add', fresh }

  const commit = await step(['commit', '-m', INIT_COMMIT_MESSAGE])
  const nothingToCommit = isFailure(commit) && NOTHING_TO_COMMIT.test(textOf(commit))
  if (isFailure(commit) && !nothingToCommit) return { runs, outcome: 'failed', at: 'commit', fresh }

  const remoteAdd = await step(['remote', 'add', 'origin', spec.remoteUrl])
  let remoteReplaced = false
  if (isFailure(remoteAdd)) {
    if (!REMOTE_EXISTS.test(textOf(remoteAdd))) {
      return { runs, outcome: 'failed', at: 'remote', fresh, nothingToCommit }
    }
    // 已存在不算失败，也不算「改过地址」：先看它现在指向哪里。
    // 地址本来就对时什么都不做——把一条成功的 set-url 也回显出来只会让人以为改了什么。
    // 读原始配置而不是 `remote get-url`：后者会套用 url.*.insteadOf 改写，
    // 配了代理的人会看到一个和配置里不同的地址，于是每次都被误判成「改过地址」。
    runs.pop()
    const current = await runGit(root, ['config', '--get', 'remote.origin.url'])
    const same = current.exitCode === 0 && current.stdout.trim() === spec.remoteUrl
    if (!same) {
      const setUrl = await step(['remote', 'set-url', 'origin', spec.remoteUrl])
      if (isFailure(setUrl)) return { runs, outcome: 'failed', at: 'remote', fresh, nothingToCommit }
      remoteReplaced = true
    }
  }

  const push = await step(GIT_PUSH_ARGS)
  if (isFailure(push)) {
    if (!PUSH_REJECTED.test(textOf(push))) {
      return { runs, outcome: 'failed', at: 'push', fresh, nothingToCommit, remoteReplaced }
    }
    // 远端有本地没有的提交：命令自己合并后重推，不把选择留给用户。
    const reconciled = await reconcileRejectedPush(root, step)
    return {
      runs,
      outcome: reconciled.outcome,
      at: reconciled.at,
      fresh,
      nothingToCommit,
      remoteReplaced,
      reconciled: reconciled.how,
    }
  }
  return { runs, outcome: 'pushed', fresh, nothingToCommit, remoteReplaced }
}

/**
 * 推送被拒后的收尾：fetch → 合并远端历史 → 重推。
 *
 * 为什么是合并而不是 force：远端那些提交（建仓库时勾的 README / 许可证）本身是用户的
 * 东西，强推会把它从历史里抹掉。合并两边的历史后重推，远端内容仍在、本地内容也在。
 *
 * 为什么 fetch 写成 `origin HEAD` 而不是裸 `origin`：裸 fetch 只是更新
 * refs/remotes/origin/*，并不会给 FETCH_HEAD 落一个可合并的源；`merge FETCH_HEAD`
 * 于是被判成「Already up to date」，重推继续被拒。带上 HEAD 才是「把远端当前分支取到
 * FETCH_HEAD」，也正是这条命令要合并的那个分支。
 *
 * 合并策略分两级，都是自动的：
 *   · 先 `--allow-unrelated-histories --no-edit`（两个仓库可能毫无共同祖先）；
 *   · 若因内容冲突失败，再 `--abort` 后用 `-X ours` 重来一次——冲突以本地为准，
 *     远端提交保留在历史里。这与本命令 `remote set-url` 的口径一致：用户明确给了目标
 *     地址，工作区内容就是意图，覆盖同名冲突是预期而不是意外。
 * 只有两步合并都失败才报失败，并把 git 的原话留在正文里。
 *
 * @param {string} root - 会话工作区根目录。
 * @param {(args: string[]) => Promise<object>} step - 执行并记录一条命令。
 * @returns {Promise<{outcome: string, at: string, how?: string}>} 收尾结果。
 */
async function reconcileRejectedPush(root, step) {
  const fetch = await step(['fetch', 'origin', 'HEAD'])
  if (isFailure(fetch)) return { outcome: 'failed', at: 'fetch' }

  const mergeArgs = ['merge', '--allow-unrelated-histories', '--no-edit']
  const merge = await step([...mergeArgs, 'FETCH_HEAD'])
  if (!isFailure(merge)) {
    const retry = await step(GIT_PUSH_ARGS)
    return isFailure(retry) ? { outcome: 'failed', at: 'push' } : { outcome: 'pushed', how: 'merged' }
  }

  // 内容冲突：退回合并前状态，再用「冲突以本地为准」合并一次。
  await step(['merge', '--abort'])
  const ours = await step([...mergeArgs, '-X', 'ours', 'FETCH_HEAD'])
  if (isFailure(ours)) {
    await step(['merge', '--abort'])
    return { outcome: 'failed', at: 'merge' }
  }
  const retry = await step(GIT_PUSH_ARGS)
  return isFailure(retry) ? { outcome: 'failed', at: 'push' } : { outcome: 'pushed', how: 'merged-ours' }
}

/** 单条命令的正文：stdout，非空 stderr 追加在其后。 */
function bodyOf(result) {
  if (result.stderr.length === 0) return result.stdout
  if (result.stdout.length > 0 && !result.stdout.endsWith('\n')) {
    return `${result.stdout}\n[stderr]\n${result.stderr}`
  }
  return `${result.stdout}[stderr]\n${result.stderr}`
}

/**
 * 每条命令一段：先回显 `$ git <参数>`，再是 stdout（非空 stderr 追加其后），最后是
 * 这一步自己的退出码 / 超时标记，原样返回、不做归纳。
 *
 * 逐条回显、逐条给标记：一次 c&p 最多三条命令，不带命令行就分不清哪段来自 add、哪段
 * 来自 commit、哪段来自 push；标记若统一追加在末尾，又会让人误以为整条序列都失败了。
 * @param {Array<{args: string[], result: object}>} runs - runSequence 的返回值。
 * @returns {string} 命令结果正文。
 */
function renderResults(runs) {
  const sections = []
  for (const { args, result } of runs) {
    const lines = [`$ git ${args.join(' ')}`]
    // 起不来子进程（git 缺失等）本身就是结果，原样报出，不当异常抛。
    if (result.spawnError !== null) {
      lines.push(`无法执行 git：${result.spawnError}`)
    } else {
      const body = bodyOf(result).replace(/\s+$/, '')
      // 暂存成功时 git add 无输出；「没说话」也是结果的一部分。
      lines.push(body.length > 0 ? body : '(no output)')
      if (result.timedOut) lines.push(`[timed out after ${TIMEOUT_MS}ms]`)
      else if (result.exitCode !== 0) lines.push(`[exit code: ${result.exitCode}]`)
    }
    sections.push(lines.join('\n'))
  }
  return sections.join('\n\n')
}

/**
 * 首次推送分支的正文补充：只写用户必须知道的那几句。
 * @param {object} flow - runInitPush 的返回值。
 * @param {{owner: string, repo: string, remoteUrl: string}} spec - parseRepoSpec 的结果。
 * @returns {string[]} 追加到正文的段落。
 */
function initPushNotes(flow, spec) {
  const notes = []
  const label = `${spec.owner}/${spec.repo}`
  if (flow.remoteReplaced === true) {
    notes.push(`origin 原本指向别的地址，已改为 ${spec.remoteUrl}。`)
  }
  if (flow.nothingToCommit === true) {
    notes.push('工作区没有可提交的改动，已直接推送仓库里已有的提交。')
  }
  if (flow.outcome === 'pushed') {
    if (flow.reconciled === 'merged') {
      notes.push(`远端 ${label} 原本有本地没有的提交，已合并两边的历史后推送成功。`)
    } else if (flow.reconciled === 'merged-ours') {
      notes.push(`远端 ${label} 原本有本地没有的提交，已合并历史后推送成功；内容冲突处一律以本地为准。`)
    }
    notes.push(`已推送到 ${label}（${spec.remoteUrl}）。`)
  }
  if (flow.outcome === 'failed') {
    notes.push(`在 ${flow.at} 这一步失败，git 的输出见上。`)
  }
  if (flow.outcome === 'not-root') {
    notes.push([
      `当前目录不是仓库根，而是 ${flow.toplevel} 的子目录。`,
      `/git ${label} 会把整个 ${flow.toplevel} 推上去，因此已拒绝。`,
      '要把它当成独立项目推送，先在当前目录执行 git init；要在那个仓库上提交推送，用 /git c&p。',
    ].join('\n'))
  }
  if (flow.outcome === 'spawn') {
    notes.push(`无法执行 git：${flow.detail}`)
  }
  return notes
}

module.exports = {
  name: 'command-git',
  inject: ['commands'],

  apply(ctx) {
    const commands = ctx.get('commands')
    if (!commands) return

    commands.register({
      name: 'git',
      description: '提交 / 推送当前会话工作区的仓库（c 提交，p 推送，c&p 提交并推送，<owner>/<repo> 初始化并首次推送到该远端仓库）',
      input: { hint: 'c | p | c&p | owner/repo' },
      handler: async ({ agent, rawInput }) => {
        // 仓库位置取自会话头，不取自参数：用户输入只挑动作，改不了 cwd。
        const root = agent && agent.session ? agent.session.header.cwd : undefined
        if (typeof root !== 'string' || root.length === 0) {
          return { kind: 'error', text: '当前会话没有工作目录，无法定位要操作的仓库。' }
        }

        const word = typeof rawInput === 'string' ? rawInput.replace(/\s+/g, '').toLowerCase() : ''
        if (word.length === 0) return { kind: 'error', text: `缺少动作参数。${USAGE}` }

        const action = INPUT_ACTIONS.get(word)
        if (action === undefined) {
          // 不是三个日常动作，就走首次推送：参数必须能解析成 owner/repo，否则给用法。
          const spec = parseRepoSpec(rawInput)
          if (spec.ok !== true) return { kind: 'error', text: `${spec.reason}。${USAGE}` }
          const flow = await runInitPush(root, spec)
          const parts = [renderResults(flow.runs), ...initPushNotes(flow, spec)]
          const failed = flow.outcome !== 'pushed'
          return { kind: failed ? 'error' : 'success', text: parts.filter((part) => part.length > 0).join('\n\n') }
        }

        const runs = await runSequence(root, STEP_SEQUENCES[action])
        const failed = runs.some(({ result }) => result.spawnError !== null || result.exitCode !== 0 || result.timedOut)
        const parts = [renderResults(runs)]

        const commitRun = runs.find(({ args }) => args[0] === 'commit')
        const nothingToCommit = commitRun !== undefined
          && commitRun.result.exitCode !== 0
          && NOTHING_TO_COMMIT.test(textOf(commitRun.result))
        if (nothingToCommit) parts.push('工作区没有可提交的改动。若只想推送已有的提交，用 /git p。')

        return { kind: failed ? 'error' : 'success', text: parts.join('\n\n') }
      },
    })
  },
}

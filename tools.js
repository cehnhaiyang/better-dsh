'use strict'

// ─────────────────────────────────────────────────────────────────────────────
// tools.js —— better-dsh 自定义工具集的唯一实现（由各预设按需声明使用）
//
// 本文件是 js / delete / browser / subAgent 四个工具的
// 唯一实现，放在仓库根。**哪个预设能用哪几个工具，由那个预设自己在
// agent.cordis.yml 里声明**：
//
//     - id: custom-tools
//       name: 'better-dsh:tools'
//       config:
//         tools: [js, delete, browser]
//
// 其中 `better-dsh:tools` 是一个占位标记，由 `~/.dsh/.js` 在生成预设声明时改写成本
// 文件的 file:// 绝对路径（DSH_ROOT 可被 DSH_HOME 覆盖，因此不能把绝对路径写死在
// 预设里）。config.tools 列出该预设要用的工具名，本文件的 apply() 只注册这些。
//
// 为什么是「预设声明」而不是「宿主平面全局挂载」（重要，别改回去）：
//   dsh-agent-preset-registry 的 activate() 会给每个预设铸一个独立作用域
//   （createScope），预设 plugins 列表里的行就在**那个预设的作用域**里挂载。
//   而 tools.register() 把注册写进哪一层由调用方上下文决定（ScopedLayers.effect →
//   scopeOf(ctx)）：
//     - 声明在预设里的行 → 进入该预设的作用域 → 只有这个预设的会话看得到；
//     - 挂成 profile 顶层条目的行 → 进入 dsh-tools 的**全局层**，而
//       ToolRuntime.view(scope) 以全局层为起点组装可见集，于是**每个**预设的会话
//       都会继承它。
//   后者会把 js / delete / browser / subAgent 这类执行能力强加给所有预设，包括设计上完全
//   不给命令行的文学类预设；而且那样一来「预设声明自己用什么工具」这句话本身就失去
//   了意义。因此本文件只提供实现，注册范围一律由预设声明决定。
//
//   顺带一提，官方工具走的正是同一条路：tool-fs / tool-goal / tool-ask-user 等都是
//   逐个声明在各预设的 plugins 列表里的，宿主平面并不预先全局挂载它们。
//
// 为什么全部裸注册、不 import defineTool：
//   本文件位于 ~/.dsh/ 根目录，不在任何 node_modules 链上，Node 的 require 向上查找
//   到不了 harness 的 node_modules，`import '@deepseek-ai/dsh-tools'` 必然失败。而
//   ctx.get('tools').register() 直接接受原始 JSON Schema 定义（dsh-mcp-client 就是
//   这样注册的），因此本文件只用 node 内置模块。
//
// 为什么【不】经由 ctx.shell（重要，别改回去）：
//   ctx.shell 是宿主平面的沙箱执行接缝。走它就必须先让沙箱给工作区根目录授予写权限
//   （Windows ACL 后端的 grantWrite / SetNamedSecurityInfoW），于是这些工具被绑上
//   「必须拿到写权限」的前置条件：
//     - 授权失败时工具直接不可用（实测 D:\the-play：SetNamedSecurityInfoW Win32 5
//       ACCESS_DENIED，命令根本没跑）；
//     - js 的 check / test 只给出一个动作名，schema 里也没有 sandbox_permissions 与
//       justification，模型无法提权重试，只能卡死。
//   一个只读检查、一次测试、一次构建，不该以写权限为前提。browser 更是如此：Chrome
//   要在沙箱之外创建 mojo 管道（沙箱内实测 platform_channel Check failed）。
//
//   因此统一用 child_process 直接执行，安全性由「不可注入」保证，而不是由沙箱保证：
//     - 命令、参数与提交信息是本文件的常量，模型触及不到、拼接不了；
//     - cwd 固定为会话工作区根（或其中写死的子目录），不取自模型输入；
//     - 带自由参数的 js（node 的 paths）/ delete / browser 各有一道边界：路径必须
//       落在会话工作区之内（绝对路径与 `..` 穿越一律拒绝，见 resolveInside）；js 的
//       check / test / build 只有一个动作名。
//
// 结构：共用基础设施 → 四个工具（各自一个 define 函数，内部符号互不污染）→ 按声明注册。
// ─────────────────────────────────────────────────────────────────────────────

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { spawn } = require('node:child_process')

// ─────────────────────────────────────────────────────────────────────────────
// 共用基础设施
// ─────────────────────────────────────────────────────────────────────────────

/** 单流、以及整段最终文本的捕获上限；超出即截断并附提示，避免输出打爆上下文。 */
const MAX_OUTPUT_BYTES = 262144

/** js / delete / browser 的输出契约完全一致：一段纯文本。 */
const textOutput = () => ({
    schema: {
        type: 'object',
        additionalProperties: false,
        properties: { output: { type: 'string' } },
        required: ['output']
    },
    render: (_args, value) => [{ type: 'text', text: value.output }]
})

/**
 * presentResult 的终端卡片半边（三个工具完全一致）。
 *
 * 会话回放时 value 可能是任意东西，取值一律防御性处理。
 */
const terminalResult = (_args, result) => {
    const value = result.value
    if (result.isError || value === undefined || typeof value !== 'object') return undefined
    return {
        card: 'terminal',
        output: typeof value.output === 'string' ? value.output : undefined
    }
}

/**
 * execute 的前置：取会话工作区根目录。
 *
 * 工作区取自会话头（`header.cwd`），不取自模型输入，因此模型无法借它改 cwd。
 * @param {object} exec - 工具执行上下文。
 * @param {string} tool - 工具名，只进报错文案。
 * @returns {string} 会话工作区根目录的绝对路径。
 */
function sessionRoot(exec, tool) {
    const agent = exec.agent
    if (agent === undefined) throw new Error(`${tool} 需要 agent 会话`)
    const root = agent.session.header.cwd
    if (typeof root !== 'string' || root.length === 0) throw new Error(`${tool} 需要会话工作区`)
    return root
}

/** 取消不是执行结果，按工具中断上报（所有执行外部命令的工具同一口径）。 */
function throwIfAborted(signal) {
    if (!signal.aborted) return
    const error = new Error('tool call aborted')
    error.name = 'AbortError'
    error.code = 'ABORTED'
    throw error
}

/**
 * 追加截断提示。
 * @param {string} text - 已捕获的文本。
 * @param {boolean} truncated - 是否被截断。
 * @param {string} [unit] - 上限的单位，随调用方的捕获口径（「字节」或「字符」）。
 * @returns {string} 可能带提示的文本。
 */
function streamText(text, truncated, unit = '字节') {
    if (!truncated) return text
    return `${text}\n[输出被截断，仅保留前 ${MAX_OUTPUT_BYTES} ${unit}]`
}

/**
 * 起一个子进程，把输出收成
 * { stdout, stderr, exitCode, timedOut, spawnError, stdoutTruncated, stderrTruncated }。
 *
 * 不走 ctx.shell（原因见文件头注释）。stdio 走管道，子进程一退出就能拿到结果——
 * 前提是它不留下继承了同一组管道的常驻子进程；browser 的守护进程正是那种情形，
 * 因此那边用自己的 runCli（文件描述符）。
 * @param {string} file - 可执行文件。
 * @param {string[]} args - 参数表（常量，模型无法触及）。
 * @param {object} options - cwd、超时预算与取消信号。
 * @returns {Promise<object>} 见上。
 */
function runPiped(file, args, { cwd, timeoutMs, signal }) {
    return new Promise((resolve) => {
        let child
        try {
            child = spawn(file, args, {
                cwd,
                windowsHide: true,
                stdio: ['ignore', 'pipe', 'pipe'],
            })
        } catch (error) {
            resolve({ stdout: '', stderr: '', exitCode: null, timedOut: false, spawnError: error.message, stdoutTruncated: false, stderrTruncated: false })
            return
        }

        const stdoutState = { chunks: [], bytes: 0, truncated: false }
        const stderrState = { chunks: [], bytes: 0, truncated: false }
        let settled = false
        let timedOut = false

        // 按 UTF-8 字节数独立计数与截断，避免中文输出按字符计数虚报「字节」上限或双流互相误标。
        const append = (state, chunk) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
            if (state.bytes >= MAX_OUTPUT_BYTES) {
                state.truncated = true
                return
            }
            const remaining = MAX_OUTPUT_BYTES - state.bytes
            if (buf.length > remaining) {
                state.chunks.push(buf.subarray(0, remaining))
                state.bytes = MAX_OUTPUT_BYTES
                state.truncated = true
                return
            }
            state.chunks.push(buf)
            state.bytes += buf.length
        }

        const timer = setTimeout(() => {
            if (settled) return
            timedOut = true
            child.kill()
        }, timeoutMs)

        const onAbort = () => child.kill()
        signal.addEventListener('abort', onAbort, { once: true })

        child.stdout.on('data', (chunk) => append(stdoutState, chunk))
        child.stderr.on('data', (chunk) => append(stderrState, chunk))

        const finish = (exitCode, spawnError) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            signal.removeEventListener('abort', onAbort)
            resolve({
                stdout: Buffer.concat(stdoutState.chunks).toString('utf8'),
                stderr: Buffer.concat(stderrState.chunks).toString('utf8'),
                exitCode,
                timedOut,
                spawnError,
                stdoutTruncated: stdoutState.truncated,
                stderrTruncated: stderrState.truncated,
            })
        }

        child.on('error', (error) => finish(null, error.message))
        child.on('close', (code) => finish(code, null))
    })
}

/**
 * 起一条外部命令；Windows 上的 .cmd 垫片（npm、node_modules/.bin 里的 tsc）无法直接
 * spawn，必须借 cmd.exe。
 *
 * 刻意 spawn cmd.exe 本身（shell: false），而不是用 spawn 的 shell: true —— 后者会把
 * 参数直接拼进命令行且不做转义（Node 对此有 DEP0190 警告），而 cmd.exe 由 Node 按
 * 参数数组逐项加引号，安全面更清楚。
 * @param {string} file - 可执行文件名（PATH 解析）。
 * @param {string[]} args - 参数表（常量，模型无法触及）。
 * @param {object} options - cwd、超时预算与取消信号。
 * @returns {Promise<object>} runPiped 的结果。
 */
function runShellCommand(file, args, options) {
    if (process.platform !== 'win32') return runPiped(file, args, options)
    // /d 跳过 AutoRun，/s 保留引号语义，/c 执行后退出。
    return runPiped(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', file, ...args], options)
}

/**
 * 一条固定命令的渲染口径：stdout，非空 stderr 追加其后，最后是退出码标记。
 *
 * 与 pwsh 工具一致——非零退出才追加 `[exit code: N]`，干净的退出不加任何标记；
 * 不做归纳、不加结论、不回显路径。
 * @param {object} result - runPiped 的返回值。
 * @param {object} options - timeoutMs，以及起不来子进程时的报错前缀。
 * @returns {string} 模型可见的文本。
 */
function renderCommandResult(result, { timeoutMs, spawnFail }) {
    // 起不来子进程（编译器/目录缺失等）本身就是结果，原样报出，不当异常抛。
    if (result.spawnError !== null) return `${spawnFail}：${result.spawnError}`
    const out = streamText(result.stdout, result.stdoutTruncated)
    const err = result.stderr.length === 0 ? '' : streamText(result.stderr, result.stderrTruncated)
    let body = out
    if (err.length > 0) {
        if (body.length > 0 && !body.endsWith('\n')) body += '\n'
        body += `[stderr]\n${err}`
    }
    if (body.length === 0) body = '(no output)'

    const markers = []
    if (result.timedOut) markers.push(`[timed out after ${timeoutMs}ms]`)
    else if (result.exitCode !== 0) markers.push(`[exit code: ${result.exitCode}]`)
    if (markers.length === 0) return body
    if (!body.endsWith('\n')) body += '\n'
    return body + markers.join('\n')
}

/** 会话内相对路径的显示形式：统一用正斜杠，Windows 的反斜杠不泄漏给模型。 */
const toDisplay = (root, absolute) => path.relative(root, absolute).split(path.sep).join('/')

/**
 * 把逗号分隔的参数拆成非空路径项。
 * @param {unknown} raw - 模型传入的 paths。
 * @returns {string[]} 去掉首尾空白后的路径项。
 */
function splitPaths(raw) {
    if (typeof raw !== 'string') return []
    return raw.split(',').map((item) => item.trim()).filter((item) => item.length > 0)
}

/**
 * 把一项相对路径解析成工作区内的绝对路径。
 *
 * 这是 js / delete / browser 三个工具的信任边界：模型输入不可信，「以项目根目录
 * 为基准」由这里强制，而不是靠模型自觉。绝对路径与 `..` 穿越都会解析到工作区之外，
 * 一律拒绝。
 * @param {string} root - 会话工作区根目录。
 * @param {string} item - 模型给出的一项路径。
 * @param {object} [options] - allowRoot：是否允许解析到工作区根目录本身；
 *   followLeaf：校验真实路径时是否跟随末尾路径项本身（执行脚本/写截图为 true，
 *   delete 为 false——仅校验父目录链，以允许安全删除工作区内的符号链接本身而不穿透父目录链接）。
 * @returns {{ok: true, absolute: string} | {ok: false, reason: string}}
 */
function resolveInside(root, item, { allowRoot = false, followLeaf = true } = {}) {
    const absolute = path.resolve(root, item)
    const relative = path.relative(root, absolute)
    if (!allowRoot && relative.length === 0) return { ok: false, reason: `${item}：不能是项目根目录本身` }
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        return { ok: false, reason: `${item}：超出项目根目录` }
    }

    // 词法边界之外再校验 realpath：防止通过 symlink / junction 穿透到工作区外。
    let rootReal
    try {
        rootReal = fs.realpathSync(root)
    } catch {
        rootReal = path.resolve(root)
    }
    let probe = followLeaf ? absolute : path.dirname(absolute)
    while (true) {
        try {
            const probeReal = fs.realpathSync(probe)
            const relReal = path.relative(rootReal, probeReal)
            if (relReal === '..' || relReal.startsWith(`..${path.sep}`) || path.isAbsolute(relReal)) {
                return { ok: false, reason: `${item}：真实路径超出项目根目录（疑似符号链接或目录联接）` }
            }
            break
        } catch (error) {
            if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
                return { ok: false, reason: `${item}：无法校验真实路径（${error.message}）` }
            }
            const parent = path.dirname(probe)
            if (parent === probe) break
            probe = parent
        }
    }
    return { ok: true, absolute }
}

/** 参数里是否真的给了一个非空字符串（会话回放时可能是任何东西）。 */
const hasText = (value) => typeof value === 'string' && value.trim().length > 0

/** presentCall 在会话回放时会收到未经校验的参数，取值一律防御性处理。 */
function pathsTitle(args) {
    const paths = args !== null && typeof args === 'object' ? args.paths : undefined
    return typeof paths === 'string' && paths.length > 0 ? paths : '…'
}

// ─────────────────────────────────────────────────────────────────────────────
// js —— 不给予命令行前提下的「检查 / 跑脚本 / 跑测试 / 构建」按钮
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 在会话工作区里执行 JavaScript 相关的四类任务，按 `action` 分派：
 *
 *   check —— 工作区根目录跑 `tsc --noEmit --pretty false`
 *   node  —— 按 paths 逐个执行项目内的 .js 脚本
 *   test  —— 工作区 test 子目录跑 `npm run test`
 *   build —— 工作区根目录跑 `npm run build`
 *
 * 四个动作都不接受额外参数：跑什么由该目录 package.json 的脚本决定，能构建出什么
 * 也由那份脚本里的显式配置决定（例如 `vite build --config <路径>`）。工具这一侧
 * 只回答「在哪跑」，不回答「构建谁」。
 *
 * 为什么四件事共用一个工具而不是四个：它们共用同一套东西——会话工作区解析、子进程
 * 捕获与截断、渲染口径，以及 Windows 上 .cmd 垫片必须借 cmd.exe 的那道处理。分成四个
 * 工具时这些要么各存一份，要么互相 import；合起来之后命令与参数仍然是本文件的常量，
 * 模型能给的只有「做哪件事」与「对哪个路径」，可注入面没有变大。
 * @param {object} tools - dsh-tools 注册表。
 */
function defineJs(tools) {
    /** 类型检查的超时预算。 */
    const CHECK_TIMEOUT_MS = 300000
    /** 跑测试 / 构建的超时预算：它们比类型检查慢得多。 */
    const TASK_TIMEOUT_MS = 600000
    /** 单个脚本的超时预算：脚本可能是构建、生成或迁移，给足 5 分钟。 */
    const SCRIPT_TIMEOUT_MS = 300000

    /** 写死的编译器参数：只检查、不产出文件，且关掉彩色输出。 */
    const TSC_ARGS = ['--noEmit', '--pretty', 'false']
    /** 向上查找 node_modules/typescript 的最大层数，覆盖 monorepo 依赖提升。 */
    const SEARCH_DEPTH = 8
    /** 测试命令所在的子目录（相对会话工作区根）。 */
    const TEST_DIR_NAME = 'test'
    /** 写死的 npm 参数：跑该目录 package.json 的 test / build 脚本。 */
    const NPM_TEST_ARGS = ['run', 'test']
    const NPM_BUILD_ARGS = ['run', 'build']

    /** 判断路径是否为存在的普通文件（失败一律视为不存在）。 */
    const isFile = (candidate) => {
        try {
            return fs.statSync(candidate).isFile()
        } catch {
            return false
        }
    }

    /** 判断路径是否为存在的目录（失败一律视为不存在）。 */
    const isDirectory = (candidate) => {
        try {
            return fs.statSync(candidate).isDirectory()
        } catch {
            return false
        }
    }

    /**
     * 从工作区根目录向上查找 TypeScript 编译器。
     *
     * 优先取 node_modules/typescript/bin/tsc：它是以 node 直接执行的 JS 入口，
     * 用 process.execPath 起子进程即可，不经任何 shell，路径无需转义。
     * 其次退回 node_modules/.bin 下的垫片，最后交给 PATH 上的 tsc。
     * @param {string} root - 会话工作区根目录。
     * @returns {{kind: 'node' | 'bin' | 'path', file?: string}} 编译器来源描述。
     */
    function resolveCompiler(root) {
        let dir = root
        for (let depth = 0; depth < SEARCH_DEPTH; depth += 1) {
            const entry = path.join(dir, 'node_modules', 'typescript', 'bin', 'tsc')
            if (isFile(entry)) return { kind: 'node', file: entry }
            const parent = path.dirname(dir)
            if (parent === dir) break
            dir = parent
        }
        const shim = path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc')
        if (isFile(shim)) return { kind: 'bin', file: shim }
        return { kind: 'path' }
    }

    /**
     * 在指定目录执行一条写死的 npm 脚本。
     *
     * 先确认目录在：否则 spawn 会把「cwd 不存在」报成 `spawn cmd.exe ENOENT`，
     * 让模型以为缺的是 cmd.exe 而不是那个目录。
     * @param {string} cwd - 执行目录（工作区内的绝对路径）。
     * @param {string[]} npmArgs - 写死的 npm 参数。
     * @param {AbortSignal} signal - 工具调用的取消信号。
     * @returns {Promise<object>} runPiped 的结果；目录不存在时按失败返回。
     */
    function runNpm(cwd, npmArgs, signal) {
        if (!isDirectory(cwd)) {
            return Promise.resolve({
                stdout: '', stderr: '', exitCode: null, timedOut: false,
                spawnError: `目录不存在：${cwd}`, stdoutTruncated: false, stderrTruncated: false,
            })
        }
        return runShellCommand('npm', npmArgs, { cwd, timeoutMs: TASK_TIMEOUT_MS, signal })
    }

    /**
     * check：在会话工作区根目录跑一次类型检查，结果原样返回。
     * @param {string} root - 会话工作区根目录。
     * @param {AbortSignal} signal - 工具调用的取消信号。
     * @returns {Promise<string>} 模型可见的文本。
     */
    async function actionCheck(root, signal) {
        const compiler = resolveCompiler(root)
        const options = { cwd: root, timeoutMs: CHECK_TIMEOUT_MS, signal }
        // 主路径完全不经过 shell：process.execPath 跑 tsc 的 JS 入口，参数是常量数组，
        // 路径里的空格、`$`、反引号都不会被任何解释器处理。
        const result = compiler.kind === 'node'
            ? await runPiped(process.execPath, [compiler.file, ...TSC_ARGS], options)
            : await runShellCommand(compiler.kind === 'bin' ? compiler.file : 'tsc', TSC_ARGS, options)
        return renderCommandResult(result, { timeoutMs: CHECK_TIMEOUT_MS, spawnFail: '无法启动 TypeScript 编译器' })
    }

    /**
     * test：在工作区的 test 子目录跑 `npm run test`。
     * @param {string} root - 会话工作区根目录。
     * @param {AbortSignal} signal - 工具调用的取消信号。
     * @returns {Promise<string>} 模型可见的文本。
     */
    async function actionTest(root, signal) {
        const result = await runNpm(path.join(root, TEST_DIR_NAME), NPM_TEST_ARGS, signal)
        return renderCommandResult(result, { timeoutMs: TASK_TIMEOUT_MS, spawnFail: '无法执行 npm run test' })
    }

    /**
     * build：在工作区根目录跑一次 `npm run build`。
     *
     * 不接受任何路径或参数：要构建的东西必须写进根 package.json 的 build 脚本里。
     * 这样「构建什么」只有一处定义（package.json），工具无法另开一条绕过它的路径。
     * @param {string} root - 会话工作区根目录。
     * @param {AbortSignal} signal - 工具调用的取消信号。
     * @returns {Promise<string>} 模型可见的文本。
     */
    async function actionBuild(root, signal) {
        const result = await runNpm(root, NPM_BUILD_ARGS, signal)
        return renderCommandResult(result, { timeoutMs: TASK_TIMEOUT_MS, spawnFail: '无法执行 npm run build' })
    }

    /** 递归时是否跳过该目录：依赖树与隐藏目录都不是项目自己的脚本。 */
    const isSkippedDir = (name) => name === 'node_modules' || name.startsWith('.')

    /**
     * 深度优先收集目录下的 .js 脚本，同一层按名称排序，保证顺序稳定可预期。
     * @param {string} dir - 已在工作区内的目录绝对路径。
     * @param {string[]} out - 收集结果，按访问顺序追加。
     */
    function walk(dir, out) {
        const entries = fs.readdirSync(dir, { withFileTypes: true })
            .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        for (const entry of entries) {
            if (entry.isDirectory()) {
                if (!isSkippedDir(entry.name)) walk(path.join(dir, entry.name), out)
            } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.js')) {
                out.push(path.join(dir, entry.name))
            }
            // 其余（符号链接、junction、设备文件等）不进递归：Dirent 对链接不报
            // isDirectory，天然既不被跟随也不会成环。点名的链接另当别论，见 collectScripts。
        }
    }

    /**
     * 收集一个路径下的所有 .js 脚本。
     *
     * 「一个路径下没有任何 .js 脚本」按失败返回而不是返回空数组：模型多半是路径
     * 写错了，静默跳过会让它以为脚本跑过了。
     * @param {string} target - 已在工作区内的绝对路径。
     * @returns {{scripts: string[], reason: string | null}}
     */
    function collectScripts(target) {
        let stat
        try {
            stat = fs.statSync(target)
        } catch {
            return { scripts: [], reason: '路径不存在' }
        }
        if (stat.isFile()) {
            return path.extname(target).toLowerCase() === '.js'
                ? { scripts: [target], reason: null }
                : { scripts: [], reason: '不是 .js 脚本' }
        }
        if (!stat.isDirectory()) return { scripts: [], reason: '既不是文件也不是目录' }

        const scripts = []
        walk(target, scripts)
        return { scripts, reason: scripts.length === 0 ? '目录下没有 .js 脚本' : null }
    }

    /**
     * 用 node 执行一个脚本。
     *
     * 用 process.execPath 而不是 'node'：那就是当前 harness 进程自己在跑的那个解释器，
     * 不依赖 PATH。返回值在共用字段之外多带 script（供渲染命令行）与 aborted（供序列
     * 中断判定）。
     * @param {string} root - 会话工作区根目录（作为 cwd，不取自模型输入）。
     * @param {string} script - 脚本的绝对路径。
     * @param {AbortSignal} signal - 工具调用的取消信号。
     * @returns {Promise<object>} 见上。
     */
    async function runScript(root, script, signal) {
        const idle = { script, stdout: '', stderr: '', exitCode: null, timedOut: false, spawnError: null, stdoutTruncated: false, stderrTruncated: false, aborted: false }
        // 信号若已中止，监听器不会再触发（abort 只派发一次），必须在这里挡住，
        // 否则取消之后仍会把后面的脚本一个个跑完。
        if (signal.aborted) return { ...idle, aborted: true }
        const result = await runPiped(process.execPath, [script], { cwd: root, timeoutMs: SCRIPT_TIMEOUT_MS, signal })
        return { script, ...result, aborted: false }
    }

    /**
     * 依次处理每个路径项，逐个执行收集到的脚本。
     *
     * 遇到第一个问题（路径不存在 / 无 .js 脚本 / 起不来子进程 / 非零退出 / 超时）就
     * 停下，不再执行后面的脚本——后面的脚本多半依赖前面的结果，继续跑只会把同一条
     * 错误重复一遍。
     * @param {string} root - 会话工作区根目录。
     * @param {string[]} items - 模型给出的路径项。
     * @param {AbortSignal} signal - 工具调用的取消信号。
     * @returns {Promise<{runs: object[], failure: string | null}>} runs 为已执行的脚本结果，
     *   failure 为让序列停下的那个问题（正常跑完为 null）。
     */
    async function runScripts(root, items, signal) {
        const runs = []
        let failure = null
        for (const item of items) {
            const resolved = resolveInside(root, item)
            if (!resolved.ok) {
                failure = resolved.reason
                break
            }
            const collected = collectScripts(resolved.absolute)
            if (collected.reason !== null) {
                failure = `${item}：${collected.reason}`
                break
            }
            let stopped = false
            for (const script of collected.scripts) {
                const run = await runScript(root, script, signal)
                runs.push(run)
                if (run.aborted || run.spawnError !== null || run.timedOut || run.exitCode !== 0) {
                    stopped = true
                    break
                }
            }
            if (stopped) break
        }
        return { runs, failure }
    }

    /**
     * 单个脚本一段：标题行是等价的命令行，正文是它的输出。
     * @param {string} root - 会话工作区根目录。
     * @param {object} run - runScript 的返回值。
     * @returns {string} 该脚本的正文。
     */
    function renderScriptRun(root, run) {
        const lines = [`$ node ${toDisplay(root, run.script)}`]
        if (run.spawnError !== null) {
            lines.push(`无法执行：${run.spawnError}`)
            return lines.join('\n')
        }
        const out = streamText(run.stdout, run.stdoutTruncated, '字节')
        if (out.length > 0) lines.push(out)
        if (run.stderr.length > 0) lines.push(`[stderr]\n${streamText(run.stderr, run.stderrTruncated, '字节')}`)
        // 无输出的脚本也可能是正常的（比如只做副作用），如实说一句，避免看起来像没跑。
        if (lines.length === 1) lines.push('(no output)')
        if (run.timedOut) lines.push(`[timed out after ${SCRIPT_TIMEOUT_MS}ms]`)
        else if (run.exitCode !== 0) lines.push(`[exit code: ${run.exitCode}]`)
        return lines.join('\n')
    }

    /**
     * 各脚本的执行结果，原样返回：stdout、stderr、退出码标记。
     *
     * 整段文本封顶：脚本数量由模型决定，不封顶会把上下文打爆。
     * @param {string} root - 会话工作区根目录。
     * @param {object[]} runs - runScripts 返回的执行结果。
     * @param {string | null} failure - 让序列停下的问题。
     * @returns {string} 模型可见的文本。
     */
    function renderScriptResults(root, runs, failure) {
        const blocks = runs.map((run) => renderScriptRun(root, run))
        if (failure !== null) blocks.push(`[失败] ${failure}`)

        const text = blocks.join('\n')
        if (text.length <= MAX_OUTPUT_BYTES) return text
        return `${text.slice(0, MAX_OUTPUT_BYTES)}\n[输出被截断，仅保留前 ${MAX_OUTPUT_BYTES} 字符]`
    }

    /**
     * node：以项目根目录为基准解析 paths，把该路径下的所有 .js 脚本按顺序逐个执行。
     *
     * paths 可以是 .js 文件，也可以是目录；目录递归取其下所有 .js 文件（跳过
     * node_modules 与以 . 开头的目录，否则 `node .` 会把整棵依赖树跑一遍）。递归不进入
     * 链接：readdir 的 Dirent 对符号链接与 junction 都不报 isDirectory，因此它们既不被
     * 跟随也不会成环；点名指向工作区外的链接会被 resolveInside 的 realpath 校验拒绝。
     * @param {string} root - 会话工作区根目录。
     * @param {object} args - 已通过 schema 校验的参数。
     * @param {AbortSignal} signal - 工具调用的取消信号。
     * @returns {Promise<string>} 模型可见的文本。
     */
    async function actionNode(root, args, signal) {
        const items = splitPaths(args.paths)
        if (items.length === 0) {
            throw new Error('js 的 action=node 需要 paths 参数：以项目根目录为基准的相对路径，多个用英文逗号分隔')
        }
        const { runs, failure } = await runScripts(root, items, signal)
        return renderScriptResults(root, runs, failure)
    }

    /** 四个动作的实现；键就是 schema 里 enum 的取值，也用于执行前的白名单校验。 */
    const ACTIONS = {
        check: (root, _args, signal) => actionCheck(root, signal),
        node: (root, args, signal) => actionNode(root, args, signal),
        test: (root, _args, signal) => actionTest(root, signal),
        build: (root, _args, signal) => actionBuild(root, signal)
    }

    tools.register({
        name: 'js',
        description:
            'Run one JavaScript task in the project, chosen by `action`; no flags or extra arguments reach the command.'
            + ' check = `tsc --noEmit --pretty false` at the project root;'
            + ' node = run the .js scripts under `paths`, in order, stopping at the first failure;'
            + ' test = `npm run test` in the `test/` subdirectory;'
            + ' build = `npm run build` at the project root.'
            + ' What runs is defined by package.json: a build target belongs in that script, never in this call.',
        parameters: {
            type: 'object',
            properties: {
                action: {
                    type: 'string',
                    enum: ['check', 'node', 'test', 'build'],
                    description: 'Which task to run. Only `node` reads `paths`.'
                },
                paths: {
                    type: 'string',
                    description: 'node: comma-separated paths relative to the project root, e.g. scripts/build.js,src.'
                        + ' A directory contributes every .js file beneath it (node_modules and dot-directories skipped).'
                }
            },
            required: ['action'],
            additionalProperties: false
        },
        output: textOutput(),
        async execute(args, exec) {
            const root = sessionRoot(exec, 'js')
            const action = args.action
            // 会话回放或手工调用可能带来 schema 之外的值：当场报错，而不是默默跑一条命令。
            if (typeof action !== 'string' || !Object.hasOwn(ACTIONS, action)) {
                throw new Error(`js 的 action 只能是 ${Object.keys(ACTIONS).join(' / ')}，收到 ${JSON.stringify(action)}`)
            }
            // paths 只对 node 有意义：给错动作就是理解错了，当场报错，而不是默默换个对象跑一遍。
            if (action !== 'node' && hasText(args.paths)) throw new Error('js 的 paths 只对 action=node 有意义')
            // build 不接受路径：构建目标只写在 package.json 的 build 脚本里。参数里带 project
            // 必须报错：静默忽略会让调用方以为构建了子项目，实际构建的是本体。
            if (hasText(args.project)) throw new Error('js 不接受 project：构建目标只能写在根 package.json 的 build 脚本里')

            const output = await ACTIONS[action](root, args, exec.signal)
            throwIfAborted(exec.signal)
            return { output }
        },
        // UI 呈现：每个动作等价于一条命令（node 动作是多条），按终端卡片呈现；回放时参数未经校验。
        presentCall: (args) => {
            const action = args !== null && typeof args === 'object' ? args.action : undefined
            if (action === 'check') return { card: 'terminal', title: `tsc ${TSC_ARGS.join(' ')}`, description: '运行 TypeScript 类型检查' }
            if (action === 'test') return { card: 'terminal', title: 'npm run test', description: '在 test 目录下运行测试' }
            if (action === 'build') return { card: 'terminal', title: 'npm run build', description: '构建项目' }
            if (action === 'node') return { card: 'terminal', title: `node ${pathsTitle(args)}`, description: '依次运行项目内的 JavaScript 脚本' }
            return { card: 'terminal', title: 'js …', description: '检查、跑脚本、跑测试或构建项目' }
        },
        presentResult: terminalResult
    })
}

// ─────────────────────────────────────────────────────────────────────────────
// delete —— 不给予命令行前提下的「删文件」按钮
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 以项目根目录为基准解析 paths 并逐个删除：是文件就删文件，是目录就删整棵目录树。
 *
 * 两道边界，都立在模型输入这一侧（见 resolveInside）：路径必须落在会话工作区之内，
 * 且不能是项目根目录本身。除此之外不设路径黑名单（例如不特判 .git）：模型点名要删
 * 什么就删什么，额外的「贴心」拦截只会让行为变得不可预测。
 *
 * 为什么用 fs.rmSync 而不是自己写递归删除：目录树删除由 Node 内置实现负责，符号
 * 链接、只读位、Windows 上的重解析点都已处理；自己写只会引入半删状态。
 *
 * 本工具用的是 fs，不是命令，因此压根没有 cwd 可谈——「不经 ctx.shell」在这里不是
 * 选择而是事实。
 * @param {object} tools - dsh-tools 注册表。
 */
function defineDelete(tools) {
    /**
     * 删除一个路径：文件删文件，目录删整棵树。
     *
     * 不存在按失败返回而不是当作「已经删掉了」：路径写错和确实删过，对模型是两件
     * 不同的事，静默算成功会让它以为清理完成了。
     * @param {string} root - 会话工作区根目录。
     * @param {string} item - 模型给出的一项路径。
     * @returns {{ok: true, display: string, tree: boolean} | {ok: false, reason: string}}
     */
    function removeOne(root, item) {
        const resolved = resolveInside(root, item, { followLeaf: false })
        if (!resolved.ok) return { ok: false, reason: resolved.reason }

        let stat
        try {
            stat = fs.lstatSync(resolved.absolute)
        } catch {
            return { ok: false, reason: `${item}：路径不存在` }
        }

        const tree = stat.isDirectory()
        try {
            fs.rmSync(resolved.absolute, { recursive: tree, force: false })
        } catch (error) {
            return { ok: false, reason: `${item}：${error.message}` }
        }
        // 目录带尾斜杠，与文件区分：一眼能看出删掉的是整棵树。
        const display = toDisplay(root, resolved.absolute) + (tree ? '/' : '')
        return { ok: true, display, tree }
    }

    /**
     * 依次删除每个路径项，遇到第一个问题就停下。
     *
     * 停下而不是跳过继续：路径写错时后面的删除多半也建立在同一个错误理解上，
     * 继续删只会把不该删的东西删掉（与 js 的 node 动作同因）。
     * @param {string} root - 会话工作区根目录。
     * @param {string[]} items - 模型给出的路径项。
     * @returns {{removed: object[], failure: string | null}}
     */
    function removeAll(root, items) {
        const removed = []
        let failure = null
        for (const item of items) {
            const result = removeOne(root, item)
            if (!result.ok) {
                failure = result.reason
                break
            }
            removed.push(result)
        }
        return { removed, failure }
    }

    /**
     * 删除结果，原样返回：删掉了哪些路径、以及让序列停下的那个问题。
     *
     * 本工具没有 stdout 可言，报的就是「做了什么」本身。
     * @param {object[]} removed - removeAll 返回的已删除项。
     * @param {string | null} failure - 让序列停下的问题。
     * @returns {string} 模型可见的文本。
     */
    function renderResult(removed, failure) {
        const lines = removed.map((entry) => `[已删除] ${entry.display}`)
        if (failure !== null) lines.push(`[失败] ${failure}`)
        // 一项都没删、也没失败，只可能是 paths 全为空——上面已按参数错误挡掉。
        if (lines.length === 0) lines.push('(没有删除任何路径)')
        return lines.join('\n')
    }

    tools.register({
        name: 'delete',
        description:
            'Delete files or directories in the project: a file is removed, a directory with its whole tree.'
            + ' Paths are deleted in order and stop at the first failure. Deletion is irreversible.',
        parameters: {
            type: 'object',
            properties: {
                paths: {
                    type: 'string',
                    description: 'Comma-separated paths relative to the project root, e.g. tmp/a.js,dist.'
                        + ' Each must exist; the project root itself is refused.'
                }
            },
            required: ['paths'],
            additionalProperties: false
        },
        output: textOutput(),
        async execute(args, exec) {
            const root = sessionRoot(exec, 'delete')
            const items = splitPaths(args.paths)
            if (items.length === 0) {
                throw new Error('delete 需要 paths 参数：以项目根目录为基准的相对路径，多个用英文逗号分隔')
            }

            const { removed, failure } = removeAll(root, items)
            return { output: renderResult(removed, failure) }
        },
        // UI 呈现：删除是一次文件操作，按终端卡片呈现（本工具没有 diff 卡片可承载删除）。
        presentCall: (args) => ({
            card: 'terminal',
            title: `delete ${pathsTitle(args)}`,
            description: '删除项目内的文件或目录'
        }),
        presentResult: terminalResult
    })
}

// ─────────────────────────────────────────────────────────────────────────────
// browser —— 不给予命令行前提下的「开浏览器」按钮
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 把模型的动作翻译成一次 agent-browser CLI 调用，把输出原样返回。
 *
 * 为什么复用 agent-browser 而不是自己接 CDP：它已经把「启动 Chrome → 连 CDP →
 * 无障碍树快照（@eN 引用）→ 动作」这条链做完并常驻守护进程，模型拿到的是
 * 200~400 token 的紧凑快照而不是整页 HTML；自己接 CDP 等于重写它，还要自己处理
 * 版本探测、端口分配、进程回收。
 *
 * 环境变量由本工具注入，不依赖用户 shell：
 *   - AGENT_BROWSER_SOCKET_DIR：守护进程套接字目录固定到系统临时目录，避开
 *     ~/.agent-browser 的 ACL 问题，也不往会话工作区里拉屎；
 *   - AGENT_BROWSER_NAMESPACE：按会话工作区散列出的命名空间，让不同项目各自拥有
 *     独立的守护进程与 Chrome 实例（详见 namespaceFor）；
 *   - AGENT_BROWSER_MAX_OUTPUT：页面文本上限，防止整页 dump 打爆上下文；
 *   - AGENT_BROWSER_HEADED：有头启动，模型看到的是真实窗口而不是无头实例。
 *     之所以走环境变量而不是给 open 加 `--headed`：拉起 Chrome 的可能是任意一条命令
 *     （守护进程被回收后的第一条 snapshot 也会拉起它），环境变量对所有路径一视同仁。
 *     附带好处：有头浏览器不受守护进程默认一小时空闲超时的约束，无头会话空闲一小时
 *     会被回收，下一条命令拿到的就是一个空白浏览器——看起来正像「页面自己刷新了」。
 * @param {object} tools - dsh-tools 注册表。
 */
function defineBrowser(tools) {
    /** 单次动作的超时预算：首次 open 要拉起整个 Chrome，给足 2 分钟。 */
    const DEFAULT_TIMEOUT_MS = 120000
    /** 超时参数的可调范围。 */
    const MIN_TIMEOUT_MS = 5000
    const MAX_TIMEOUT_MS = 300000
    /** 单流捕获上限（字符）；快照本身已被 MAX_OUTPUT 限长，这里只兜底。 */
    const MAX_OUTPUT_CHARS = 131072
    /** 守护进程套接字目录：固定、可写、与会话无关。 */
    const SOCKET_DIR = path.join(os.tmpdir(), 'dsh-browser-sockets')
    /** 页面文本上限（agent-browser 侧截断）。 */
    const PAGE_MAX_OUTPUT = '20000'
    /** 截图默认落盘目录（相对会话工作区）。 */
    const SHOT_DIR = '.browser'

    /**
     * 由会话工作区推导浏览器命名空间。
     *
     * agent-browser 的默认会话名是 `default`，所有调用共用同一个守护进程与同一个
     * Chrome 实例：不同项目会互相看到对方的页面，A 项目 snapshot 出来的元素其实是
     * B 项目的。命名空间把守护进程套接字与浏览器实例按工作区隔开，同时保留
     * 「同一项目内多次调用复用同一浏览器」这个必要行为（登录态、已打开的页面）。
     *
     * 用工作区绝对路径的散列而不是路径本身：命名空间会出现在套接字文件名里，
     * 中文、空格与长路径都会成为隐患。大小写归一，Windows 上同一目录不会分裂成两个。
     * @param {string} root - 会话工作区根目录。
     * @returns {string} agent-browser 命名空间名。
     */
    function namespaceFor(root) {
        const normalized = path.resolve(root).toLowerCase()
        const digest = crypto.createHash('sha1').update(normalized).digest('hex')
        return `dsh-${digest.slice(0, 16)}`
    }

    /**
     * 定位 agent-browser CLI。
     *
     * 优先用全局 npm 安装里的 JS 入口并以 process.execPath 执行：不依赖 PATH、
     * 不受 .cmd 包装层影响（Windows 上直接 spawn .cmd 需要 shell: true，而 shell
     * 会把模型参数当成命令解析，等于开了一个注入入口）。
     * @returns {{command: string, prefix: string[]}}
     */
    function locateCli() {
        const appData = process.env.APPDATA
        if (typeof appData === 'string' && appData.length > 0) {
            const entry = path.join(appData, 'npm', 'node_modules', 'agent-browser', 'bin', 'agent-browser.js')
            if (fs.existsSync(entry)) return { command: process.execPath, prefix: [entry] }
        }
        // 非 Windows / 自定义安装：交给 PATH，但同样不经过 shell。
        return { command: 'agent-browser', prefix: [] }
    }

    /**
     * 把模型的动作翻译成 agent-browser 的参数表。
     *
     * 每个分支只做「参数拼装 + 缺参校验」，不含业务判断：动作语义由 CLI 定义，
     * 本工具不替它猜。缺参一律抛错而不是发一条注定失败的命令——CLI 的报错信息
     * 对模型远不如一句「click 需要 target」有用。
     * @param {object} args - 已通过 schema 校验的参数。
     * @param {string} root - 会话工作区根目录。
     * @returns {{argv: string[], display: string}}
     */
    function buildCommand(args, root) {
        const need = (name, value) => {
            if (typeof value !== 'string' || value.trim().length === 0) {
                throw new Error(`${args.action} 需要 ${name} 参数`)
            }
            return value.trim()
        }

        switch (args.action) {
            case 'open': {
                const url = need('url', args.url)
                return { argv: ['open', url], display: `open ${url}` }
            }
            case 'snapshot': {
                const argv = ['snapshot', '-i', '-c']
                if (typeof args.target === 'string' && args.target.length > 0) argv.push('-s', args.target)
                return { argv, display: 'snapshot' }
            }
            case 'click': {
                const target = need('target', args.target)
                return { argv: ['click', target], display: `click ${target}` }
            }
            case 'fill': {
                const target = need('target', args.target)
                if (typeof args.text !== 'string') throw new Error('fill 需要 text 参数')
                return { argv: ['fill', target, args.text], display: `fill ${target}` }
            }
            case 'press': {
                const key = need('key', args.key)
                return { argv: ['press', key], display: `press ${key}` }
            }
            case 'wait': {
                // target 可以是选择器或毫秒数；text 走「等文本出现」。
                if (typeof args.text === 'string' && args.text.length > 0) {
                    return { argv: ['wait', '--text', args.text], display: `wait text ${args.text}` }
                }
                const target = need('target', args.target)
                return { argv: ['wait', target], display: `wait ${target}` }
            }
            case 'get': {
                const what = need('what', args.what)
                const argv = ['get', what]
                if (what !== 'title' && what !== 'url') {
                    const target = need('target', args.target)
                    argv.push(target)
                    return { argv, display: `get ${what} ${target}` }
                }
                return { argv, display: `get ${what}` }
            }
            case 'eval': {
                const script = need('script', args.script)
                return { argv: ['eval', script], display: 'eval' }
            }
            case 'screenshot': {
                const raw = typeof args.path === 'string' && args.path.length > 0
                    ? args.path
                    : path.join(SHOT_DIR, `shot-${Date.now()}.png`)
                const resolved = resolveInside(root, raw, { allowRoot: true })
                if (!resolved.ok) throw new Error(resolved.reason)
                fs.mkdirSync(path.dirname(resolved.absolute), { recursive: true })
                const argv = ['screenshot', resolved.absolute]
                if (args.full === true) argv.push('--full')
                return { argv, display: `screenshot ${toDisplay(root, resolved.absolute)}` }
            }
            case 'close':
                return { argv: ['close'], display: 'close' }
            default:
                throw new Error(`未知的 action：${String(args.action)}`)
        }
    }

    /**
     * 读一个捕获文件的内容（读不到就当空）。
     * @param {string} file - 文件路径。
     * @returns {string}
     */
    function readCapture(file) {
        try {
            return fs.readFileSync(file, 'utf8')
        } catch {
            return ''
        }
    }

    /**
     * 执行一次 agent-browser 调用并收齐输出。
     *
     * stdio 必须落到文件描述符，不能用管道：agent-browser 首次调用会拉起常驻守护
     * 进程，守护进程继承了父进程的 stdout/stderr；管道因此永不关闭，Node 的 close
     * 事件要等到守护进程退出才触发——实测每次 open 都会白等满整个超时预算。换成
     * 文件描述符后 CLI 一退出就拿到结果。
     * @param {string} root - 会话工作区根目录（作为 cwd）。
     * @param {string[]} argv - agent-browser 参数。
     * @param {number} timeoutMs - 超时预算。
     * @param {AbortSignal} signal - 工具调用的取消信号。
     * @returns {Promise<object>}
     */
    function runCli(root, argv, timeoutMs, signal) {
        const idle = { stdout: '', stderr: '', exitCode: null, timedOut: false, spawnError: null, truncated: false, aborted: false }
        if (signal.aborted) return Promise.resolve({ ...idle, aborted: true })

        const cli = locateCli()

        let dir
        try {
            dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-browser-'))
        } catch (error) {
            return Promise.resolve({ ...idle, spawnError: error.message })
        }
        const outFile = path.join(dir, 'stdout.log')
        const errFile = path.join(dir, 'stderr.log')

        let outFd
        let errFd
        try {
            outFd = fs.openSync(outFile, 'a')
            errFd = fs.openSync(errFile, 'a')
        } catch (error) {
            fs.rmSync(dir, { recursive: true, force: true })
            return Promise.resolve({ ...idle, spawnError: error.message })
        }

        return new Promise((resolve) => {
            let settled = false
            // 先声明后赋值：spawn 同步抛错时 settle 会立刻执行，此时这两个变量必须已存在。
            let timer
            let onAbort = () => { }
            const cleanup = () => {
                try { fs.closeSync(outFd) } catch { /* 已关闭 */ }
                try { fs.closeSync(errFd) } catch { /* 已关闭 */ }
                // Windows 上超时强杀后子进程可能尚未释放日志句柄，避免 rmSync 抛 EBUSY/EPERM 打崩回调。
                try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* 忽略临时目录清理失败 */ }
            }
            const settle = (value) => {
                if (settled) return
                settled = true
                clearTimeout(timer)
                signal.removeEventListener('abort', onAbort)
                const stdout = readCapture(outFile)
                const truncated = stdout.length > MAX_OUTPUT_CHARS
                cleanup()
                resolve({ ...value, stdout: truncated ? stdout.slice(0, MAX_OUTPUT_CHARS) : stdout, truncated })
            }

            let child
            try {
                child = spawn(cli.command, [...cli.prefix, ...argv], {
                    cwd: root,
                    windowsHide: true,
                    stdio: ['ignore', outFd, errFd],
                    env: {
                        ...process.env,
                        AGENT_BROWSER_SOCKET_DIR: SOCKET_DIR,
                        // 按工作区隔离：不设它，所有项目共用 default 会话与同一个 Chrome。
                        AGENT_BROWSER_NAMESPACE: namespaceFor(root),
                        AGENT_BROWSER_MAX_OUTPUT: PAGE_MAX_OUTPUT,
                        // 有头：CLI 的 --help 原文是「--headed  Show browser window (not headless)
                        // (or AGENT_BROWSER_HEADED env)」。走环境变量而不是给 open 加 --headed：
                        // 任何一条命令需要拉起 Chrome 时都带上它，模型不必记着带参数。
                        AGENT_BROWSER_HEADED: '1',
                    },
                })
            } catch (error) {
                settle({ ...idle, spawnError: error.message })
                return
            }

            timer = setTimeout(() => {
                child.kill()
                settle({ ...idle, stderr: readCapture(errFile), timedOut: true })
            }, timeoutMs)

            onAbort = () => child.kill()
            signal.addEventListener('abort', onAbort, { once: true })

            child.on('error', (error) => settle({ ...idle, stderr: readCapture(errFile), spawnError: error.message }))
            child.on('close', (code) => settle({ ...idle, stderr: readCapture(errFile), exitCode: code }))
        })
    }

    /**
     * 结果呈现：stdout 原样在前，stderr 与退出码标记在后。
     *
     * 与 js 同一口径——干净的退出不加任何标记，非零退出追加
     * `[exit code: N]`，不做归纳、不加结论。
     * @param {object} run - runCli 的返回值。
     * @param {string} display - 等价的命令摘要。
     * @returns {string} 模型可见的文本。
     */
    function renderRun(run, display) {
        const lines = [`$ browser ${display}`]
        if (run.spawnError !== null) {
            lines.push(`无法执行：${run.spawnError}`)
            return lines.join('\n')
        }
        const out = run.stdout.trim()
        if (out.length > 0) lines.push(out)
        if (run.stderr.trim().length > 0) lines.push(`[stderr]\n${run.stderr.trim()}`)
        if (lines.length === 1) lines.push('(no output)')
        if (run.truncated) lines.push(`[输出被截断，仅保留前 ${MAX_OUTPUT_CHARS} 字符]`)
        if (run.timedOut) lines.push(`[timed out after ${run.timeoutMs}ms]`)
        else if (run.exitCode !== 0) lines.push(`[exit code: ${run.exitCode}]`)
        return lines.join('\n')
    }

    /** presentCall 在会话回放时会收到未经校验的参数，取值一律防御性处理。 */
    function browserTitle(args) {
        if (args === null || typeof args !== 'object') return '…'
        const action = typeof args.action === 'string' ? args.action : '…'
        const target = [args.url, args.target, args.key, args.what].find((v) => typeof v === 'string' && v.length > 0)
        return target === undefined ? action : `${action} ${target}`
    }

    tools.register({
        name: 'browser',
        description:
            'Drive a real Chrome window (not headless); one action per call: open (url), snapshot (optional target'
            + ' to scope it; re-snapshot after every page change), click (target), fill (target, text), press (key),'
            + ' wait (text, else target = selector or ms), get (what, plus target unless title or url), eval (script),'
            + ' screenshot (optional path, optional full), close. The browser persists across calls; close it when done.',
        parameters: {
            type: 'object',
            properties: {
                action: {
                    type: 'string',
                    enum: ['open', 'snapshot', 'click', 'fill', 'press', 'wait', 'get', 'eval', 'screenshot', 'close'],
                    description: 'Action to perform.'
                },
                url: { type: 'string', description: 'open: page URL; https:// is prepended when omitted.' },
                target: {
                    type: 'string',
                    description: 'Element reference from snapshot (@e1) or a CSS selector; for wait, also milliseconds.'
                },
                text: { type: 'string', description: 'fill: text to type. wait: text to wait for; takes precedence over target.' },
                key: { type: 'string', description: 'press: key name, e.g. Enter, Tab, Control+a.' },
                what: {
                    type: 'string',
                    enum: ['title', 'url', 'text', 'html', 'value', 'attr'],
                    description: 'get: field to read; title and url need no target.'
                },
                script: { type: 'string', description: 'eval: JavaScript expression evaluated in the page.' },
                path: {
                    type: 'string',
                    description: 'screenshot: output path relative to the project root; defaults to .browser/shot-<time>.png.'
                },
                full: { type: 'boolean', description: 'screenshot: capture the full page instead of the viewport.' },
                timeout: { type: 'number', description: 'Timeout in ms, clamped to 5000-300000; default 120000.' }
            },
            required: ['action'],
            additionalProperties: false
        },
        output: textOutput(),
        async execute(args, exec) {
            const root = sessionRoot(exec, 'browser')
            const { argv, display } = buildCommand(args, root)
            const timeoutMs = typeof args.timeout === 'number'
                ? Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, args.timeout))
                : DEFAULT_TIMEOUT_MS

            const run = await runCli(root, argv, timeoutMs, exec.signal)
            run.timeoutMs = timeoutMs
            throwIfAborted(exec.signal)
            return { output: renderRun(run, display) }
        },
        // UI 呈现：一次浏览器动作等价于一条命令，按终端卡片呈现。
        presentCall: (args) => ({
            card: 'terminal',
            title: `browser ${browserTitle(args)}`,
            description: '用真实浏览器打开或操作页面'
        }),
        presentResult: terminalResult
    })
}

// ─────────────────────────────────────────────────────────────────────────────
// subAgent —— 固定类型子代理
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 固定子代理类型表。
 *
 * 父模型只能选择 type 并给出 goal；提供商、模型、思考强度、提示词与工具集
 * 都由这里以及对应的 agent preset 固定，调用方无法覆盖。concurrencySafe 决定
 * 同一批工具调用中的调度方式：只读审查可以并行，会写工作区的修改必须串行。
 */
const SUBAGENT_TYPES = {
    code_review: {
        label: '代码审查',
        description: '只读代码审查：检查正确性、缺陷、风险与实现偏差，输出带证据的审查报告。',
        agentPreset: 'subagent-code-review',
        provider: 'jarvisai',
        model: 'gpt-6-astra',
        reasoningEffort: 'max',
        concurrencySafe: true,
    },
    code_revise: {
        label: '代码修改',
        description: '代码修改：在目标范围内编辑文件，运行项目检查/测试，并汇报改动与验证结果。',
        agentPreset: 'subagent-code-revise',
        provider: 'agent2api',
        model: 'deepseek-v4.1-flash',
        reasoningEffort: 'high',
        concurrencySafe: false,
    },
}

/**
 * 把子代理最终输出的 text 内容块合成纯文本。
 * @param {unknown} output - SubagentResult.output，回放时可能是非数组。
 * @returns {string} 去掉首尾空白后的文本。
 */
function renderSubagentOutput(output) {
    if (!Array.isArray(output)) return ''
    return output
        .filter((block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('\n')
        .trim()
}

/**
 * 注册 subAgent：启动固定类型子代理并等它完成后返回最终报告。
 *
 * 复用 DSH 的 subagent 服务与子代理会话；delivery='caller' 使结果直接作为
 * 本次工具调用的返回值，而不是给父代理追加后台完成通知。这样父代理在该
 * 工具调用期间无法进入下一步，恢复时拿到的是完整子代理结果。
 * @param {object} tools - dsh-tools 注册表。
 * @param {object} ctx - 插件上下文，用于读取 host 级 subagents 服务。
 */
function defineSubAgent(tools, ctx) {
    tools.register({
        name: 'subAgent',
        description:
            'Run one fixed specialized subagent and wait for its final report. Use `code_review` for a'
            + ' read-only review of code, bugs, and risks; use `code_revise` to edit code and run project checks.'
            + ' The subagent has a fixed provider, model, prompt, and tool set, and does not see this conversation;'
            + ' pass a complete, self-contained goal. The tool returns after the child finishes.'
            + ' Read-only code_review calls may run in parallel; code_revise calls are serialized.',
        parameters: {
            type: 'object',
            properties: {
                type: {
                    type: 'string',
                    enum: Object.keys(SUBAGENT_TYPES),
                    description: Object.entries(SUBAGENT_TYPES)
                        .map(([name, entry]) => `${name}: ${entry.description}`)
                        .join(' ')
                },
                goal: {
                    type: 'string',
                    minLength: 1,
                    description: 'Complete, self-contained goal for the subagent: objective, scope/files, context,'
                        + ' constraints, acceptance criteria, and expected output. The child does not see this conversation.'
                }
            },
            required: ['type', 'goal'],
            additionalProperties: false
        },
        output: textOutput(),
        isConcurrencySafe: (args) => args !== null
            && typeof args === 'object'
            && typeof args.type === 'string'
            && SUBAGENT_TYPES[args.type]?.concurrencySafe === true,
        async execute(args, exec) {
            const typeName = args.type
            const type = typeof typeName === 'string' && Object.hasOwn(SUBAGENT_TYPES, typeName)
                ? SUBAGENT_TYPES[typeName]
                : undefined
            if (type === undefined) {
                throw new Error(`subAgent 的 type 只能是 ${Object.keys(SUBAGENT_TYPES).join(' / ')}，收到 ${JSON.stringify(typeName)}`)
            }
            if (typeof args.goal !== 'string' || args.goal.trim().length === 0) {
                throw new Error('subAgent 需要非空的 goal：请提供完整、自包含的目标')
            }
            const agent = exec.agent
            if (agent === undefined) throw new Error('subAgent 需要 agent 会话')
            const subagents = ctx.get('subagents')
            if (subagents === undefined) throw new Error('subAgent 需要 DSH 子代理服务（subagents）')
            throwIfAborted(exec.signal)

            const activation = await subagents.startActivation({
                provider: 'spawn',
                label: type.label,
                prompt: [{ type: 'text', text: args.goal }],
                parent: agent,
                agentPreset: type.agentPreset,
                agentOptions: {
                    provider: type.provider,
                    model: type.model,
                    reasoningEffort: type.reasoningEffort,
                },
                signal: exec.signal,
                delivery: 'caller',
            })
            // 调用方中止后必须释放已发布的 activation；信号只负责发布前的取消。
            const cancel = () => {
                activation.dispose().catch(() => { })
            }
            exec.signal.addEventListener('abort', cancel, { once: true })
            if (exec.signal.aborted) cancel()
            try {
                const result = await activation.result
                throwIfAborted(exec.signal)
                const output = renderSubagentOutput(result.output)
                if (result.stopReason !== 'completed') {
                    const diagnostic = typeof result.diagnostic === 'string' && result.diagnostic.length > 0
                        ? `：${result.diagnostic}`
                        : ''
                    const partial = output.length > 0 ? `\n\n子代理最后输出：\n${output}` : ''
                    throw new Error(`subAgent ${typeName} 未完成（${result.stopReason}）${diagnostic}${partial}`)
                }
                return { output: output.length > 0 ? output : '(subagent 已完成，但没有返回文本结果)' }
            } finally {
                exec.signal.removeEventListener('abort', cancel)
            }
        }
    })
}

// ─────────────────────────────────────────────────────────────────────────────
// 注册
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 本文件提供的全部工具：名字 → 定义函数。
 *
 * 名字表同时也是 `config.tools` 的合法取值集合：预设声明了表外的名字直接报错，
 * 而不是静默少装一个工具（静默少装的表现是模型调不到工具，很难查）。
 */
const DEFINITIONS = {
    js: defineJs,
    delete: defineDelete,
    browser: defineBrowser,
    subAgent: defineSubAgent
}

/** 本文件提供的全部工具名，按声明顺序（也是注册顺序）。 */
const TOOL_NAMES = Object.keys(DEFINITIONS)

module.exports = {
    // 与 profile patch / 预设声明里的条目 id 同名（与其余自建插件的条目 id 同一约定），日志里好对号。
    name: 'custom-tools',
    // subAgent 依赖 host 子代理服务；其余工具只依赖 tools 注册表（不需要 shell 接缝）。
    inject: ['tools', 'subagents'],
    // 非 Cordis 字段：只给 ~/.dsh/.js 做契约核对用，加载器不读它。
    TOOL_NAMES,

    // 刻意不声明 Cordis 的 `Config` 模式：cordis 要求它是一个 schemastery schema
    // （内部直接读 `Config['~standard'].validate`），而本文件不在任何 node_modules
    // 链上、require 不到 schemastery。config 因此原样传进来，由 apply() 自己校验
    // （见下），报错文案也更贴切。
    //
    // 缺省行为：没有 config.tools 就一个都不注册，而不是「默认全给」——漏写声明时
    // 宁可少装工具（当场报错、一眼能看出声明写错了），也不要凭空把执行能力给到一个
    // 没声明它的预设。
    apply(ctx, config) {
        const tools = ctx.get('tools')
        if (tools === undefined) {
            console.error('[custom-tools] 缺少 tools 服务（宿主组合未挂载 @deepseek-ai/dsh-tools）；本次未注册任何工具')
            return
        }
        const wanted = Array.isArray(config?.tools) ? config.tools : []
        if (wanted.length === 0) {
            console.error('[custom-tools] 声明里没有 config.tools（或为空）：本预设不会获得任何自定义工具。'
                + `请写成 config: { tools: [${TOOL_NAMES.join(', ')}] } 的相应子集。`)
            return
        }
        const unknown = wanted.filter((name) => DEFINITIONS[name] === undefined)
        if (unknown.length > 0) {
            console.error(`[custom-tools] 声明了未知工具 ${unknown.map((n) => `'${n}'`).join('、')}；`
                + `可用的是：${TOOL_NAMES.join(' / ')}（这些名字不会被注册）`)
        }
        for (const name of wanted) {
            const define = DEFINITIONS[name]
            if (define !== undefined) define(tools, ctx)
        }
    }
}
// Root 桥接：权限状态 + 无线调试配对 + adb root 通道。
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync, symlinkSync, unlinkSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { connect } from 'node:net'

const run = promisify(execFile)
const DIR = dirname(fileURLToPath(import.meta.url))
const PROBES = join(DIR, '..', 'probes.py')
const ADB = '/usr/bin/adb'
const HOME = process.env.DSH_HOME || '/root/.dsh'
const AGENTS = join(HOME, 'AGENTS.md')
const RUN_DIR = join(HOME, 'run')
const SOCK = join(RUN_DIR, 'rootbridge.sock')
const LOG = join(RUN_DIR, 'rootbridge.log')
const LEGACY_DIR = join(DIR, '..')
const HOOK_START = '<!-- dsh-go-root-bridge:start -->'
const HOOK_END = '<!-- dsh-go-root-bridge:end -->'

/** 从 daemon.log 首行取通道/uid，避免说明块落后于真实状态。 */
function bridgeInfo() {
  try {
    const lines = readFileSync(LOG, 'utf8').split('\n')
      .filter((l) => l.startsWith('{"bridge"'))
    const j = JSON.parse(lines[lines.length - 1] || '{}')
    return { backend: j.backend, bridge: 'online', bridge_uid: j.uid }
  } catch { return null }
}

function hookText(d) {
  const info = (d && d.backend) ? d : (bridgeInfo() || d || {})
  const be = info.backend === 'rootd' ? '本机 rootd 服务'
    : info.backend === 'adb' ? 'adb su 通道'
    : 'root 桥（探测完成后自动识别）'
  const uid = info.bridge === 'online' ? String(info.bridge_uid ?? 0) : '待探测'
  return [
    HOOK_START,
    '## Root 桥接（这台手机有 root，直接用）',
    '',
    `通道：${be}，uid ${uid}，SELinux ksu 域；不依赖 adb，不需要每次授权。`,
    '',
    '- 调用一律用 `rb`，不要自己拼 socket：',
    '  `rb exec \'id\'`、`rb list host:/data/adb`、`rb read host:/path`、',
    '  `rb write host:/path`（内容走 stdin）、`rb stat/rm/mkdir host:/path`。',
    '- 路径默认在容器 rootfs；宿主真实路径加 `host:` 前缀（/data、/system、/sdcard、/proc…）。',
    '- 只在需要 root 时用（别的应用数据、系统分区、内核日志）；普通文件继续用普通读写工具。',
    '- 验证真伪：`rb exec \'ls /data/adb\'` 能列出宿主目录才算真 root；容器 proot 会把 uid 显示成 0，不能只看 id。',
    '- 不通时不用管：daemon 常驻并每 10 秒轮询，module 每 2 秒对齐 token，通常在几秒内自己恢复。',
    HOOK_END,
  ].join('\n')
}

function readAgents() {
  try { return existsSync(AGENTS) ? readFileSync(AGENTS, 'utf8') : '' } catch { return '' }
}

function stripHook(text) {
  const a = text.indexOf(HOOK_START)
  if (a < 0) return text
  const b = text.indexOf(HOOK_END)
  const tail = b < 0 ? '' : text.slice(b + HOOK_END.length)
  return (text.slice(0, a).replace(/\s+$/, '') + tail).replace(/^\n+/, '')
}

/** 写入/刷新全局说明块；每个新会话都会读到 ~/.dsh/AGENTS.md。 */
export function syncHook(d) {
  try {
    const base = stripHook(readAgents())
    const next = (base ? base.replace(/\s+$/, '') + '\n\n' : '') + hookText(d || last) + '\n'
    if (next !== readAgents()) writeFileSync(AGENTS, next)
    return { ok: true, on: true }
  } catch (e) {
    return { ok: false, on: false, err: String((e && e.message) || e).slice(0, 80) }
  }
}

export function removeHook() {
  try {
    const cur = readAgents()
    const next = stripHook(cur)
    if (next !== cur) writeFileSync(AGENTS, next)
    return { ok: true, on: false }
  } catch (e) {
    return { ok: false, on: true, err: String((e && e.message) || e).slice(0, 80) }
  }
}

export function hookState() {
  return readAgents().includes(HOOK_START)
}

export const name = 'dsh-go-root-bridge'

let last = null
let st = {
  connAddr: '192.168.1.154:34189',
  pairAddr: '',
  pairCode: '',
  paired: false,
  root: null,
  uidOut: '',
  log: '',
}

const sh = (cmd, args, timeout = 15000) =>
  run(cmd, args, { timeout }).then(r => String(r.stdout || '') + String(r.stderr || '')).catch(e =>
    'ERR: ' + String((e && (e.stderr || e.message)) || e).slice(0, 160))

async function adbState() {
  try {
    const out = await sh(ADB, ['devices'], 8000)
    const line = out.split('\n').slice(1).map(l => l.trim()).find(l => /\sdevice$/.test(l))
    if (!line) return
    const serial = line.split(/\s+/)[0]
    st.connAddr = serial
    const idOut = await sh(ADB, ['-s', serial, 'shell', 'su', '-c', 'id'], 15000)
    st.uidOut = idOut.trim().slice(0, 80)
    st.root = /uid=0/.test(idOut)
    if (!st.root) {
      const id2 = await sh(ADB, ['-s', serial, 'shell', 'id'], 8000)
      st.uidOut = id2.trim().slice(0, 80)
    }
  } catch {}
}

async function probe() {
  await adbState()
  try {
    const { stdout } = await run('python3', [PROBES], { timeout: 20000 })
    last = JSON.parse(stdout)
  } catch (e) {
    last = { error: String((e && e.message) || e).slice(0, 80) }
  }
  return last
}

async function doPair(v) {
  const pairAddr = String(v.pairAddr || st.pairAddr || '').trim()
  const code = String(v.pairCode || st.pairCode || '').trim()
  const connAddr = String(v.connAddr || st.connAddr || '').trim()
  const ip = pairAddr.split(':')[0]
  const lines = []
  if (!pairAddr.includes(':') || !/^\d{6}$/.test(code)) {
    st.paired = false
    return { ok: false, log: '格式不对：配对地址要带端口，配对码是 6 位数字' }
  }
  lines.push('$ adb pair ' + pairAddr)
  lines.push(await sh(ADB, ['pair', pairAddr, code], 15000))
  if (!/success|paired/i.test(lines[lines.length - 1])) {
    st.paired = false
    return { ok: false, log: lines.join('\n') }
  }
  lines.push('$ adb connect ' + connAddr)
  lines.push(await sh(ADB, ['connect', connAddr], 10000))
  if (!/connected|already/i.test(lines[lines.length - 1])) {
    st.paired = false
    return { ok: false, log: lines.join('\n') }
  }
  st.paired = true
  lines.push('$ adb shell id')
  const idOut = await sh(ADB, ['-s', connAddr, 'shell', 'id'], 10000)
  lines.push(idOut.trim())
  st.uidOut = idOut.trim().slice(0, 80)
  st.root = /uid=0/.test(idOut)
  if (!st.root) {
    lines.push('$ adb root && 重连')
    lines.push(await sh(ADB, ['-s', connAddr, 'root'], 10000))
    await new Promise(r => setTimeout(r, 1200))
    lines.push(await sh(ADB, ['connect', connAddr], 10000))
    const id2 = await sh(ADB, ['-s', connAddr, 'shell', 'id'], 10000)
    lines.push(id2.trim())
    st.uidOut = id2.trim().slice(0, 80)
    st.root = /uid=0/.test(id2)
  }
  return { ok: st.root, log: lines.join('\n').slice(0, 1800) }
}

function decorate(d) {
  const bridgeOnline = d.bridge === 'online'
  const root = bridgeOnline || !!d.root
  return {
    rootLabel: bridgeOnline
      ? ('root ✓' + (d.backend === 'rootd' ? '（本机服务）'
        : d.backend === 'adb' ? '（adb 通道）' : '（桥接 uid ' + (d.bridge_uid || 0) + '）'))
      : root ? '已提权' : '未提权',
    hookLabel: d.stat_hook ? '生效' : '未生效',
    injectLabel: hookState() ? '已注入' : '未注入',
    uidLabel: String(d.uid ?? '?'),
    rebootLabel: d.backend === 'adb' ? '可用（adb su）'
      : d.backend === 'rootd' ? '可用（rootd 本机服务）'
      : d.reboot_errno === 0 ? '旧式内核通道可用' : ('旧式内核通道不可用（errno ' + d.reboot_errno + '）'),
    fdLabel: d.driver_fd === null || d.driver_fd === undefined ? '无' : String(d.driver_fd),
    adbLabel: st.root === true ? ('root ✓ ' + (st.connAddr || ''))
      : st.uidOut ? ('shell · 无 root') : '未连接',
    note: bridgeOnline
      ? (d.backend === 'rootd'
        ? 'Root 桥在线（本机 root 服务，uid 0，不依赖 adb）：宿主全盘可读写，路径加 host: 前缀。'
        : d.backend === 'adb'
        ? 'Root 桥在线（adb root 通道，uid 0）：宿主全盘可读写，路径加 host: 前缀。'
        : 'Root 桥在线：全盘文件可读。root 操作由 Agent 走 bc.py，仍经既有审批。')
      : (root
        ? '已提权。'
        : '桥正在自动就绪：装好 KSU 模块后重启一次手机即可，之后开机自启、token 自动同步，不用再点任何按钮。若超过两分钟仍未就绪，打开「Root 诊断」看是哪一项没通过。'),
  }
}

function report(d) {
  const lines = []
  lines.push('uid: ' + (d.uid ?? '?') + (d.root ? ' (root)' : ''))
  lines.push('stat 钩子: ' + (d.stat_hook ? '生效' : '未生效'))
  lines.push('reboot: errno ' + (d.reboot_errno ?? '?'))
  lines.push('adb: ' + (st.root === null ? '未连接' : (st.root ? 'root' : '未提权')))
  if (st.uidOut) lines.push('adb id: ' + st.uidOut)
  if (d.error) lines.push('错误: ' + d.error)
  return lines.join('\n')
}

// ── 全自动：装完插件就自己铺好 rb 命令、daemon 与后台守护 ────────────────────
const RB_PATH = '/root/bin/rb'
const RB_LINK = '/usr/local/bin/rb'

/** 运行时目录：socket、锁和日志都放 $DSH_HOME/run，不污染 node_modules。 */
function migrateRuntime() {
  try { mkdirSync(RUN_DIR, { recursive: true, mode: 0o700 }) } catch {}
  // 旧版把运行文件放在插件目录里：日志搬过去，socket/lock 直接清掉
  try {
    if (!existsSync(LOG) && existsSync(join(LEGACY_DIR, 'daemon.log'))) {
      renameSync(join(LEGACY_DIR, 'daemon.log'), LOG)
    }
  } catch {}
  for (const f of ['.rootbridge.sock', '.rootbridge.sock.lock']) {
    try { if (existsSync(join(LEGACY_DIR, f))) unlinkSync(join(LEGACY_DIR, f)) } catch {}
  }
}

const RB_SRC = `#!/usr/bin/env python3
"""rb — Root 桥命令行。用法：
  rb exec "<命令>"                 以 uid 0 在宿主执行
  rb list [host:]<路径>           列目录
  rb read [host:]<路径>           读文件（二进制安全，输出到 stdout）
  rb write [host:]<路径> <源文件>  写入（源文件为 - 时读 stdin）
  rb stat [host:]<路径> / rb rm / rb mkdir / rb ping
容器路径自动映射到 rootfs；宿主路径请加 host: 前缀（/data /system /sdcard 直通）。"""
import base64, json, socket, sys

SOCK = ${JSON.stringify(SOCK)}


def call(req, timeout=180):
    c = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    c.settimeout(timeout)
    c.connect(SOCK)
    c.sendall((json.dumps(req) + "\\n").encode())
    buf = b""
    while b"\\n" not in buf:
        ch = c.recv(1 << 16)
        if not ch:
            break
        buf += ch
    c.close()
    return json.loads(buf.decode("utf-8", "replace"))


def main():
    a = sys.argv[1:]
    if not a:
        print(__doc__)
        return 0
    op = a[0]
    if op == "ping":
        r = call({"op": "exec", "cmd": "id"})
        print((r.get("out") or r.get("err") or "").strip())
        return 0 if r.get("ok") else 1
    if op == "exec":
        r = call({"op": "exec", "cmd": a[1], "timeout": 180})
        sys.stdout.write(r.get("out") or r.get("err") or "")
        return 0 if r.get("ok") else 1
    if op == "read":
        r = call({"op": "read", "path": a[1]})
        if not r.get("ok"):
            print(r.get("err"), file=sys.stderr)
            return 1
        sys.stdout.buffer.write(base64.b64decode(r["b64"]))
        return 0
    if op == "write":
        data = sys.stdin.buffer.read() if a[2] == "-" else open(a[2], "rb").read()
        r = call({"op": "write", "path": a[1], "b64": base64.b64encode(data).decode()})
        return 0 if r.get("ok") else (print(r.get("err"), file=sys.stderr) or 1)
    if op in ("stat", "rm", "mkdir", "list"):
        r = call({"op": op, "path": a[1]})
        print((r.get("out") or r.get("err") or "").rstrip())
        return 0 if r.get("ok") else 1
    print(__doc__)
    return 2


if __name__ == "__main__":
    try:
        sys.exit(main())
    except OSError as e:
        print("root 桥未就绪（%s）：daemon 会自动重连，稍后再试" % e, file=sys.stderr)
        sys.exit(3)
`

/** 铺好 rb 命令（内容变了才写），返回是否可用。 */
function ensureRb() {
  try {
    let cur = ''
    try { cur = readFileSync(RB_PATH, 'utf8') } catch {}
    if (cur !== RB_SRC) {
      mkdirSync('/root/bin', { recursive: true })
      writeFileSync(RB_PATH, RB_SRC, { mode: 0o755 })
      try { chmodSync(RB_PATH, 0o755) } catch {}
      try { if (!existsSync(RB_LINK)) symlinkSync(RB_PATH, RB_LINK) } catch {}
    }
    return true
  } catch { return false }
}

/** daemon 没在跑就拉起来（监督器自己会常驻重试）。 */
function ensureDaemon() {
  try { mkdirSync(RUN_DIR, { recursive: true, mode: 0o700 }) } catch {}
  return new Promise((resolve) => {
    const c = connect(SOCK)
    let done = false
    const fin = (v) => { if (done) return; done = true; try { c.destroy() } catch {} ; resolve(v) }
    c.setTimeout(1500, () => fin(false))
    c.on('error', () => fin(false))
    c.on('connect', () => fin(true))
  }).then((alive) => {
    if (alive) return true
    try {
      spawn('/bin/sh', [join(DIR, '..', 'daemon', 'start.sh')],
        { detached: true, stdio: 'ignore' }).unref()
    } catch {}
    return false
  })
}

/** 直接走 daemon 的 unix socket，比起子进程快。 */
function rbCall(req, timeout = 20000) {
  return new Promise((resolve) => {
    const c = connect(SOCK)
    let buf = ''
    let done = false
    const fin = (v) => { if (done) return; done = true; try { c.destroy() } catch {} ; resolve(v) }
    c.setTimeout(timeout, () => fin({ ok: false, err: 'timeout' }))
    c.on('error', (e) => fin({ ok: false, err: String((e && e.message) || e).slice(0, 120) }))
    c.on('connect', () => c.write(JSON.stringify(req) + '\n'))
    c.on('data', (d) => {
      buf += String(d)
      const i = buf.indexOf('\n')
      if (i >= 0) { try { fin(JSON.parse(buf.slice(0, i))) } catch { fin({ ok: false, err: 'bad-reply' }) } }
    })
  })
}

async function shx(cmd, timeout = 20000) {
  const r = await rbCall({ op: 'exec', cmd, timeout }, timeout + 5000)
  if (r && r.ok) return String(r.out || '').trim()
  return 'ERR ' + ((r && r.err) || 'no-reply')
}

let diagCache = null

/** 采集一次诊断快照：通道、rootd 进程、模块文件、token、审计尾巴。 */
export async function diagSnapshot() {
  const t0 = Date.now()
  const [idOut, psOut, statusOut, modOut, verOut, auditOut, fileOut, logOut] = await Promise.all([
    shx('id'),
    shx("ps -A -o pid,etime,args 2>/dev/null | grep -F 'nc -lk -s 127.0.0.1' | grep -v grep"),
    shx('cat /data/adb/dsh/bridge/status 2>/dev/null'),
    shx('ls /data/adb/modules/dsh_rootbridge 2>/dev/null'),
    shx("grep -m1 '^version=' /data/adb/modules/dsh_rootbridge/module.prop 2>/dev/null"),
    shx('tail -n 3 /data/adb/dsh/bridge/audit.log 2>/dev/null'),
    shx('ls -ln /data/adb/dsh/bridge/token /data/adb/dsh/bridge/handler.sh 2>/dev/null'),
    shx('tail -n 2 /data/adb/dsh/bridge/service.log 2>/dev/null'),
  ])
  const ms = Date.now() - t0
  const kv = (txt, k) => {
    const m = new RegExp('^' + k + '=(.*)$', 'm').exec(txt || '')
    return m ? m[1].trim() : ''
  }
  const rootOk = /uid=0/.test(idOut)
  const running = /\bnc\b/.test(psOut) || /47200/.test(psOut)
  const checks = []
  checks.push({ title: 'root 执行', detail: rootOk ? idOut.slice(0, 46) : idOut.slice(0, 46), tone: rootOk ? 'good' : 'bad' })
  checks.push({ title: 'rootd 监听 47200', detail: running ? psOut.split('\n')[0].slice(0, 46) : '没有 nc 进程', tone: running ? 'good' : 'bad' })
  checks.push({ title: 'KSU 模块', detail: modOut ? modOut.split('\n').join(' ') : '未安装', tone: /service\.sh/.test(modOut) ? 'good' : 'warn' })
  checks.push({ title: 'token / handler', detail: (fileOut || '').split('\n').length + ' 个文件', tone: /token/.test(fileOut) && /handler/.test(fileOut) ? 'good' : 'warn' })
  checks.push({ title: 'socket 往返', detail: ms + ' ms', tone: ms < 3000 ? 'good' : 'warn' })
  diagCache = {
    ts: new Date().toTimeString().slice(0, 8),
    uidLine: rootOk ? 'uid 0 · ksu' : 'uid ≠ 0',
    port: kv(statusOut, 'port') || '47200',
    version: (verOut || '').replace(/^version=/, '') || '?',
    rootfs: kv(statusOut, 'rootfs') || '未探测',
    pid: (psOut.match(/^\s*(\d+)/) || [])[1] || kv(statusOut, 'pid') || '—',
    etime: (psOut.match(/^\s*\d+\s+(\S+)/) || [])[1] || '—',
    audit: auditOut || '（无记录）',
    log: logOut || '（无日志）',
    ms,
    checks,
    raw: [idOut, psOut, statusOut, modOut, verOut, auditOut, fileOut, logOut].join('\n---\n'),
  }
  return diagCache
}

function zh(caps) { return !String(caps && caps.locale || 'zh').startsWith('en') }

/** 只有宿主提供 dshGo.panel 时才注册原生面板；旧版没有这个服务也能用核心桥。 */
function registerPanels(ctx) {
  const go = ctx && ctx.dshGo
  if (!go || typeof go.panel !== 'function') return
  ctx.dshGo.panel('perms', {
      view: (scope, caps) => {
        const Z = zh(caps)
        const t = (a, b) => (Z ? a : b)
        return { v: 2, type: 'stack', title: t('权限状态', 'Permissions'), children: [
          { type: 'metric', label: t('提权状态', 'Root'), value: { $: 'data.rootLabel' } },
          { type: 'keyValue', items: [
            { label: t('内核钩子', 'hook'), value: { $: 'data.hookLabel' } },
            { label: t('会话说明', 'brief'), value: { $: 'data.injectLabel' } },
            { label: 'adb', value: { $: 'data.adbLabel' } },
            { label: 'uid', value: { $: 'data.uidLabel' } },
            { label: t('reboot 通道', 'reboot'), value: { $: 'data.rebootLabel' } },
          ] },
          { type: 'callout', tone: 'info', text: { $: 'data.note' } },
          { type: 'form', label: t('无线调试配对', 'Wireless pairing'),
            submit: 'pair', submitLabel: t('配对并连接', 'Pair & connect'),
            children: [
              { type: 'textField', label: t('连接地址', 'Connect addr'),
                bind: 'data.connAddr', placeholder: '192.168.1.154:连接端口', required: true },
              { type: 'textField', label: t('配对地址', 'Pair addr'),
                bind: 'data.pairAddr', placeholder: '192.168.1.154:配对端口', required: true },
              { type: 'textField', label: t('配对码', 'Code'),
                bind: 'data.pairCode', placeholder: t('6 位数字', '6 digits'),
                required: true, maxLength: 6 },
            ] },
          { type: 'actions', items: [
            { label: t('重新探测', 'Re-probe'), action: 'reprobe', style: 'primary' },
            { label: t('注入说明', 'Inject'), action: 'hookon' },
            { label: t('移除说明', 'Remove'), action: 'hookoff' },
            { label: t('复制报告', 'Copy'), action: 'copyreport' },
          ] },
        ] }
      },
      data: (scope, emit, caps) => {
        emit(decorate({ ...(last || {}), ...{ root: st.root === true || (last && last.root) } }))
        emit({ ...decorate({ ...(last || {}), ...{ root: st.root === true || (last && last.root) } }),
          connAddr: st.connAddr, pairAddr: st.pairAddr, pairCode: st.pairCode })
        probe().then((d) => {
          emit(decorate({ ...d, root: st.root === true || d.root }))
        }).catch(() => {})
        return () => {}
      },
      actions: {
        pair: (scope, event) => {
          const v = (event && event.value) || {}
          return {
            pending: { label: '正在配对…', timeoutMs: 60000 },
            result: async (signal) => {
              const r = await doPair(v)
              return { toast: r.ok ? '配对成功，adb 已 root' : '配对失败，看日志', patch: {
                ...decorate(last || {}), adbLabel: st.root ? 'root ✓' : '失败', note: r.log } }
            },
          }
        },
        reprobe: () => ({ refresh: true, toast: '正在重新探测…' }),
        hookon: () => {
          const r = syncHook(last)
          return r.ok
            ? { toast: '已写入 AGENTS.md，新会话直接生效', patch: { injectLabel: '已注入' } }
            : { toast: '写不进去：' + r.err }
        },
        hookoff: () => {
          const r = removeHook()
          return r.ok
            ? { toast: '已移除会话说明', patch: { injectLabel: '未注入' } }
            : { toast: '移除失败：' + r.err }
        },
        copyreport: () => last ? { copy: report(last), toast: '报告已复制' } : { toast: '没有结果' },
        insert: () => last ? { insert: '[Root 桥接]\n' + report(last) } : { toast: '没有结果' },
      },
    })
    ctx.dshGo.panel('diag', {
      view: (scope, caps) => {
        const Z = zh(caps)
        const t = (a, b) => (Z ? a : b)
        return { v: 2, type: 'stack', title: t('诊断', 'Diagnostics'), children: [
          { type: 'metric', label: t('root 通道', 'Root'), value: { $: 'data.uidLine' },
            caption: { $: 'data.ts' }, tone: 'good' },
          { type: 'keyValue', items: [
            { label: 'rootd pid', value: { $: 'data.pid' } },
            { label: t('运行时长', 'uptime'), value: { $: 'data.etime' } },
            { label: 'port', value: { $: 'data.port' } },
            { label: t('模块版本', 'module'), value: { $: 'data.version' } },
            { label: t('往返', 'rtt'), value: { $: 'data.ms' } },
          ] },
          { type: 'steps', items: { $: 'data.steps' } },
          { type: 'list', items: { $: 'data.checks' } },
          { type: 'callout', tone: 'info', text: { $: 'data.footer' } },
          { type: 'actions', items: [
            { label: t('重新自检', 'Re-check'), action: 'diagreload', style: 'primary' },
            { label: t('重启 rootd', 'Restart'), action: 'restart' },
            { label: t('整理目录', 'Tidy'), action: 'tidy' },
            { label: t('同步 token', 'Sync token'), action: 'sync' },
            { label: t('复制诊断', 'Copy'), action: 'diagcopy' },
          ] },
        ] }
      },
      data: (scope, emit) => {
        const paint = (d) => emit({
          ...d,
          steps: [
            { label: 'unix socket', status: d.ms ? 'done' : 'failed' },
            { label: 'root 执行', status: d.uidLine === 'uid 0 · ksu' ? 'done' : 'failed' },
            { label: 'rootd 常驻', status: d.pid === '—' ? 'failed' : 'done' },
            { label: '模块 v' + d.version, status: d.version === '?' ? 'todo' : 'done' },
          ],
          footer: '审计：' + String(d.audit || '').split('\n').slice(-1)[0].slice(0, 80)
            + '；rootfs=' + String(d.rootfs).split('/').slice(-3).join('/'),
        })
        diagSnapshot().then(paint).catch((e) => emit({ uidLine: '采集失败', checks: [], steps: [],
          footer: String((e && e.message) || e).slice(0, 80), pid: '—', etime: '—', port: '—', version: '?', ms: 0 }))
        return () => {}
      },
      actions: {
        diagreload: () => ({ refresh: true, toast: '正在自检…' }),
        restart: () => ({
          pending: { label: '重启 rootd…', timeoutMs: 30000 },
          result: async () => {
            const cmd = "setsid sh -c 'sleep 2; sh /data/adb/dsh/bridge/restart.sh' >/dev/null 2>&1 & echo scheduled"
            const out = await shx(cmd, 15000)
            const d = await diagSnapshot()
            return { toast: /scheduled/.test(out) ? 'rootd 正在重启' : '重启结果不明：' + out.slice(0, 40),
              patch: { ...d, steps: [], checks: d.checks, footer: '重启后自检 ' + d.ts } }
          },
        }),
        tidy: () => ({
          pending: { label: '清理历史遗留…', timeoutMs: 20000 },
          result: async () => {
            const out = await shx('sh /data/adb/dsh/bridge/tidy.sh 2>&1 | tail -n 8', 20000)
            const d = await diagSnapshot()
            return { toast: /clean|清理后|removed/.test(out) ? '已整理：' + out.split('\n').slice(-2)[0] : '整理结果：' + out.slice(0, 60),
              patch: { ...d, steps: [], checks: d.checks, footer: '整理后自检 ' + d.ts } }
          },
        }),
        sync: () => ({
          pending: { label: '重新同步 token…', timeoutMs: 20000 },
          result: async () => {
            const r = await rbCall({ op: 'sync' }, 15000)
            const d = await diagSnapshot()
            const out = String(r.out || r.err || '')
            return { toast: /RB_SYNCED/.test(out) ? 'token 已同步：' + out.replace('__RB_SYNCED__', '').trim() : '同步失败：' + out.slice(0, 60),
              patch: { ...d, steps: [], checks: d.checks, footer: '同步后自检 ' + d.ts } }
          },
        }),
        diagcopy: () => diagCache
          ? { copy: '[Root 桥诊断]\n' + diagCache.raw.slice(0, 6000), toast: '诊断已复制' }
          : { toast: '还没有采集结果' },
      },
    })
}

export function apply(ctx) {
  // 核心桥不依赖 dshGo 服务：没有原生面板的旧版 DSH 也能铺好 rb 和 daemon。
  migrateRuntime()
  ensureRb()
  setTimeout(() => { ensureDaemon() }, 2500)
  const timer = setInterval(() => { ensureRb(); ensureDaemon() }, 60000)
  if (typeof timer.unref === 'function') timer.unref()
  try { syncHook(last) } catch {}
  const mountUi = (scope) => {
    try { registerPanels(scope) } catch {
      // 面板协议不兼容时只跳过 UI，不影响 rb 与 daemon。
    }
  }
  if (ctx && typeof ctx.inject === 'function') {
    try { ctx.inject(['dshGo'], mountUi); return } catch {}
  }
  if (ctx && ctx.dshGo) mountUi(ctx)
}

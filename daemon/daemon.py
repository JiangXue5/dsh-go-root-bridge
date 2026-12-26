#!/usr/bin/env python3
"""Root 桥守护进程：提权后监听 unix socket，提供全盘文件操作。
宿主路径用 "host:" 前缀（内部经 /proc/1/root/ 穿透 proot 视图）。
协议：每连接一个 JSON 请求 → 一个 JSON 响应。"""
import base64
import ctypes
import json
import os
import socket
import subprocess
import sys
import time

DSH_HOME = os.environ.get('DSH_HOME') or '/root/.dsh'
RUN_DIR = os.path.join(DSH_HOME, 'run')
SOCK = os.path.join(RUN_DIR, 'rootbridge.sock')
LEGACY_SOCK = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), '.rootbridge.sock')
HOST_PREFIX = '/proc/1/root'

# ── adb root 后端（KSU 3.x 移除了 reboot 超级调用，改走 adb shell su）
import shlex
ADB = '/usr/bin/adb'
ROOTFS = '/data/data/io.github.ccch1mneyyy.dsh_app/files/runtime/rootfs'
PASSTHRU = ('/sdcard', '/storage', '/dev', '/proc', '/sys', '/data', '/system',
            '/vendor', '/apex', '/mnt/media_rw', '/acct')
BACKEND = None  # None=尚未拿到 root；'kernel'|'rootd'|'adb' 由探测决定
ADB_SERIAL = None
ROOTD = ('127.0.0.1', 47200)
TOKEN_FILE = '/root/.dsh/rb_token'


def adb_raw(args, timeout=90, stdin=None):
    if isinstance(stdin, str):
        stdin = stdin.encode()
    cmd = [ADB] + (['-s', ADB_SERIAL] if ADB_SERIAL else []) + args
    r = subprocess.run(cmd, capture_output=True, timeout=timeout, input=stdin)
    out = r.stdout or b''
    if isinstance(stdin, str):
        return out.decode('utf-8', 'replace')
    return (out + (r.stderr or b'')).decode('utf-8', 'replace') if isinstance(r.stdout, bytes) else out


def _su_exec(cmd, timeout=90):
    # adb shell 会把 argv 拼成一行交给设备 shell，必须自己带上引号
    return adb_raw(['shell', 'su -c ' + shlex.quote(cmd)], timeout)


def adb_root_ok():
    """无线调试 shell 是否已通过 KSU 拿到 root（uid=0）。"""
    global ADB_SERIAL
    try:
        out = adb_raw(['devices'], 10)
        for line in out.splitlines()[1:]:
            f = line.split()
            if len(f) >= 2 and f[1] == 'device':
                ADB_SERIAL = f[0]
                break
    except Exception:
        return False
    if not ADB_SERIAL:
        return False
    try:
        r = su_exec('id -u', 20).strip().splitlines()
        return bool(r) and r[-1].strip() == '0'
    except Exception:
        return False


def _rootd_round(cmd, tok, timeout):
    c = socket.create_connection(ROOTD, timeout=min(timeout, 20))
    c.settimeout(timeout)
    c.sendall((tok + '\n' + base64.b64encode(cmd.encode('utf-8')).decode() + '\n').encode())
    buf = b''
    while b'__RB_END__' not in buf and b'__RB_DENY__' not in buf:
        ch = c.recv(65536)
        if not ch:
            break
        buf += ch
        if len(buf) > 64 * 1024 * 1024:
            break
    c.close()
    return buf.decode('utf-8', 'replace')


def rootd_sync(timeout=30):
    """请宿主侧把 token 重新同步进容器（容器重建 / token 失配时用）。"""
    try:
        c = socket.create_connection(ROOTD, timeout=min(timeout, 10))
        c.settimeout(timeout)
        c.sendall(b'__RB_SYNC__\n')
        buf = b''
        while b'__RB_SYNCED__' not in buf:
            ch = c.recv(4096)
            if not ch:
                break
            buf += ch
        c.close()
        return buf.decode('utf-8', 'replace').strip()
    except OSError as e:
        return '__RB_SYNC_FAIL__ %s' % e


def rootd_exec(cmd, timeout=90):
    """经本机 root 通道（KSU 模块常驻服务，127.0.0.1 + token）执行命令。"""
    for attempt in (0, 1):
        try:
            tok = open(TOKEN_FILE).read().strip()
        except OSError:
            tok = ''
        out = _rootd_round(cmd, tok, timeout)
        if '__RB_DENY__' not in out:
            return out.replace('__RB_END__', '')
        if attempt == 1:
            break
        rootd_sync()  # token 失配：请宿主重推一次，再试
    return '__RB_DENY__'


def rootd_ok():
    global BACKEND
    try:
        r = rootd_exec('id -u', 20).strip().splitlines()
        if r and r[-1].strip() == '0':
            BACKEND = 'rootd'
            return True
    except Exception:
        pass
    return False


def su_exec(cmd, timeout=90):
    return rootd_exec(cmd, timeout) if BACKEND == 'rootd' else _su_exec(cmd, timeout)


def host_path(path):
    """容器路径 → 宿主路径。host: 前缀直通；Android 系统路径直通；其余落在 rootfs 下。"""
    if path.startswith('host:'):
        return path[5:]
    for pre in PASSTHRU:
        if path == pre or path.startswith(pre + '/'):
            return path
    return ROOTFS + path


def read_uid():
    for line in open('/proc/self/status'):
        if line.startswith('Uid'):
            return int(line.split()[1])


def escalate():
    """在本进程内：reboot 取 driver fd → ioctl GRANT_ROOT，重试直到 uid==0。
    （proot 对 reboot 的拦截是间歇性的，多试几次；crash 由外层监督重启）"""
    libc = ctypes.CDLL(None, use_errno=True)
    for attempt in range(10):
        try:
            buf = ctypes.create_string_buffer(b"/tmp/x\x00", 32)
            libc.syscall(142, 0xDEADBEEF, 0xCAFEBABE, 0, buf)
            v = int.from_bytes(buf.raw[:4], 'little')
            if 0 <= v < 1024:
                libc.ioctl(v, 0x4B01, 0)  # KSU_IOCTL_GRANT_ROOT
                if read_uid() == 0:
                    global BACKEND
                    BACKEND = 'kernel'
                    return True
        except Exception:
            pass
    return False


def use_adb():
    global BACKEND
    if adb_root_ok():
        BACKEND = 'adb'
        return True
    return False


def real(path):
    """提权后视图切到宿主侧，容器路径会失效：优先直取，失败则经 /proc/1/root 穿透。"""
    if path.startswith('host:'):
        return HOST_PREFIX + path[5:]
    p = path
    if not os.path.lexists(p):
        alt = HOST_PREFIX + p
        if os.path.lexists(alt):
            return alt
    return p


def op_list(path):
    p = real(path)
    items = []
    for name in sorted(os.listdir(p))[:500]:
        full = os.path.join(p, name)
        try:
            st = os.lstat(full)
            items.append({'name': name, 'dir': os.path.isdir(full) and not os.path.islink(full),
                          'size': st.st_size})
        except OSError:
            items.append({'name': name, 'err': True})
    return {'ok': True, 'items': items}


def op_read(path, max_bytes=4 * 1024 * 1024):
    with open(real(path), 'rb') as f:
        data = f.read(max_bytes)
    return {'ok': True, 'b64': base64.b64encode(data).decode(), 'size': len(data),
            'trunc': len(data) == max_bytes}


def op_write(path, b64):
    p = real(path)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, 'wb') as f:
        f.write(base64.b64decode(b64))
    return {'ok': True}


def op_stat(path):
    st = os.stat(real(path))
    return {'ok': True, 'size': st.st_size, 'mode': oct(st.st_mode), 'mtime': st.st_mtime}


def op_mkdir(path):
    os.makedirs(real(path), exist_ok=True)
    return {'ok': True}


def op_rm(path):
    p = real(path)
    if os.path.isdir(p) and not os.path.islink(p):
        import shutil
        shutil.rmtree(p)
    else:
        os.remove(p)
    return {'ok': True}


def op_exec(cmd, timeout=30):
    r = subprocess.run(['sh', '-c', cmd], capture_output=True, text=True, timeout=timeout)
    return {'ok': True, 'out': (r.stdout + r.stderr)[:200000]}


OPS = {'list': lambda a: op_list(a['path']),
       'read': lambda a: op_read(a['path'], a.get('max', 4 * 1024 * 1024)),
       'write': lambda a: op_write(a['path'], a['b64']),
       'stat': lambda a: op_stat(a['path']),
       'mkdir': lambda a: op_mkdir(a['path']),
       'rm': lambda a: op_rm(a['path']),
       'exec': lambda a: op_exec(a['cmd'], a.get('timeout', 30))}


# ── adb 后端的各项操作（设备端执行，真实 uid 0）
def _basename(p):
    p = p.rstrip('/')
    return p.rsplit('/', 1)[-1] or '/', (p if p else '/')


def adb_op_list(path):
    p = host_path(path)
    out = su_exec("find %s -maxdepth 1 -mindepth 1 -exec stat -c '%%F|%%s|%%n' {} +" % shlex.quote(p))
    items = []
    for line in out.splitlines():
        parts = line.split('|', 2)
        if len(parts) != 3:
            continue
        kind, size, full = parts
        name = full.rstrip('/').rsplit('/', 1)[-1]
        items.append({'name': name, 'dir': kind.startswith('directory'),
                      'size': int(size) if size.isdigit() else 0})
    items.sort(key=lambda x: (not x['dir'], x['name']))
    return {'ok': True, 'items': items[:500]}


def adb_op_read(path, max_bytes=4 * 1024 * 1024):
    p = host_path(path)
    out = su_exec('base64 %s' % shlex.quote(p), 120)
    out = ''.join(out.split())
    data = base64.b64decode(out) if out else b''
    cut = data[:max_bytes]
    return {'ok': True, 'b64': base64.b64encode(cut).decode(), 'size': len(cut),
            'trunc': len(data) > max_bytes}


def adb_op_write(path, b64):
    p = host_path(path)
    d = shlex.quote(os.path.dirname(p) or '/')
    su_exec('mkdir -p ' + d, 30)
    if BACKEND == 'rootd':
        tmp = '/data/adb/dsh/tmp/.up.b64'
        CH = 180000
        first = True
        for i in range(0, len(b64), CH):
            redir = '>' if first else '>>'
            su_exec("printf '%s' " + shlex.quote(b64[i:i + CH]) + ' ' + redir + ' ' + tmp, 120)
            first = False
        out = su_exec('base64 -d %s > %s && rm -f %s && echo OK' % (tmp, shlex.quote(p), tmp), 120)
    else:
        tmp = '/data/local/tmp/.rb_upload.b64'
        adb_raw(['shell', 'rm -f ' + tmp])
        adb_raw(['shell', 'cat > ' + tmp], 120, stdin=b64)
        out = su_exec('base64 -d %s > %s && rm -f %s && echo OK' % (tmp, shlex.quote(p), tmp), 120)
    if 'OK' not in out:
        return {'ok': False, 'err': out.strip()[:300]}
    return {'ok': True}


def adb_op_stat(path):
    p = host_path(path)
    out = su_exec("stat -c '%%s|%%f|%%Y' %s" % shlex.quote(p), 30).strip().splitlines()
    if not out:
        return {'ok': False, 'err': 'stat empty'}
    size, mode, mtime = (out[-1].split('|') + ['0', '0', '0'])[:3]
    return {'ok': True, 'size': int(size), 'mode': oct(int(mode, 16)) if mode else '0o0',
            'mtime': int(float(mtime)) if mtime else 0}


def adb_op_mkdir(path):
    su_exec('mkdir -p %s' % shlex.quote(host_path(path)), 30)
    return {'ok': True}


def adb_op_rm(path):
    su_exec('rm -rf %s' % shlex.quote(host_path(path)), 60)
    return {'ok': True}


def adb_op_exec(cmd, timeout=60):
    return {'ok': True, 'out': su_exec(cmd, timeout)[:200000]}


ADB_OPS = {'list': lambda a: adb_op_list(a['path']),
           'read': lambda a: adb_op_read(a['path'], a.get('max', 4 * 1024 * 1024)),
           'write': lambda a: adb_op_write(a['path'], a['b64']),
           'stat': lambda a: adb_op_stat(a['path']),
           'mkdir': lambda a: adb_op_mkdir(a['path']),
           'rm': lambda a: adb_op_rm(a['path']),
           'exec': lambda a: adb_op_exec(a['cmd'], a.get('timeout', 60))}


def handle(req):
    op = req.get('op')
    if op == 'sync':  # 请宿主重推 token（不计入后端分发，rootd/adb 都能用）
        return {'ok': True, 'out': rootd_sync()}
    if BACKEND is None and op not in ('sync',):
        return {'ok': False, 'err': 'no-backend'}  # 容器里的 proot 会把 uid 显示成 0，不能当真
    fn = (ADB_OPS if BACKEND in ('adb', 'rootd') else OPS).get(op)
    if fn is None:
        return {'ok': False, 'err': 'unknown op'}
    try:
        return fn(req)
    except Exception as e:
        return {'ok': False, 'err': '%s: %s' % (type(e).__name__, e)}


def pick_backend():
    """依次尝试内核通道 / rootd / adb，成功即固定下来。"""
    try:
        if escalate():
            return
    except Exception:
        pass
    if rootd_ok():
        return
    try:
        use_adb()
    except Exception:
        pass


def main():
    # 单实例锁：多个监督器并存时只有一个能绑定 socket
    try:
        os.makedirs(RUN_DIR, mode=0o700, exist_ok=True)
    except OSError:
        pass
    try:
        import fcntl
        lk = open(SOCK + '.lock', 'w')
        fcntl.flock(lk, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        print(json.dumps({'bridge': 'dup-instance'}), flush=True)
        sys.exit(0)
    # 旧版 socket/lock 在插件目录里，迁移后清掉，避免继续绑到 node_modules
    for old in (LEGACY_SOCK, LEGACY_SOCK + '.lock'):
        try:
            os.remove(old)
        except OSError:
            pass
    # 先在容器视图里建好 socket（提权后 mount 视图会切换，但已打开的 fd 依然有效）
    try:
        os.remove(SOCK)
    except OSError:
        pass
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(SOCK)
    os.chmod(SOCK, 0o600)
    srv.listen(8)
    srv.settimeout(5)
    print(json.dumps({'bridge': 'waiting', 'sock': SOCK}), flush=True)

    last_try = 0.0
    announced = False
    while True:
        # 没有可用后端时，每 10 秒轮询一次（开机后 rootd 起来即自动接上）
        if BACKEND is None and time.time() - last_try > 10:
            last_try = time.time()
            pick_backend()
            if BACKEND and not announced:
                announced = True
                print(json.dumps({'bridge': 'online', 'uid': 0, 'backend': BACKEND,
                                  'serial': ADB_SERIAL, 'sock': SOCK}), flush=True)
        try:
            conn, _ = srv.accept()
        except socket.timeout:
            continue
        except OSError:
            break
        try:
            conn.settimeout(120)
            buf = b''
            while b'\n' not in buf:
                chunk = conn.recv(65536)
                if not chunk:
                    break
                buf += chunk
                if len(buf) > 32 * 1024 * 1024:
                    break
            if buf.strip():
                resp = handle(json.loads(buf.decode('utf-8', 'replace')))
            else:
                resp = {'ok': False, 'err': 'empty'}
            conn.sendall((json.dumps(resp, ensure_ascii=False) + '\n').encode())
        except Exception as e:
            try:
                conn.sendall((json.dumps({'ok': False, 'err': str(e)[:200]}) + '\n').encode())
            except OSError:
                pass
        finally:
            conn.close()


if __name__ == '__main__':
    main()

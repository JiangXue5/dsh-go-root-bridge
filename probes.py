#!/usr/bin/env python3
"""Root bridge 探测脚本：输出 JSON 权限报告。所有路径相对插件目录。"""
import json
import os
import subprocess
import sys

BASE = os.path.dirname(os.path.abspath(__file__))
DSH_HOME = os.environ.get('DSH_HOME') or '/root/.dsh'
SOCK = os.path.join(DSH_HOME, 'run', 'rootbridge.sock')
START = os.path.join(BASE, 'daemon', 'start.sh')

out = {}


def rootd_exec(cmd, timeout=10):
    """在宿主 rootd 通道里执行命令，返回去掉结束标记的输出。"""
    import base64 as _b64, socket as _sk
    tok = open('/root/.dsh/rb_token').read().strip()
    c = _sk.create_connection(('127.0.0.1', 47200), timeout=timeout)
    c.settimeout(timeout)
    try:
        c.sendall((tok + '\n' + _b64.b64encode(cmd.encode()).decode() + '\n').encode())
        buf = b''
        while b'__RB_END__' not in buf:
            ch = c.recv(4096)
            if not ch:
                break
            buf += ch
        return buf.decode('utf-8', 'replace').replace('__RB_END__', '').strip()
    finally:
        c.close()


def read_uid():
    try:
        for line in open('/proc/self/status'):
            if line.startswith('Uid'):
                return int(line.split()[1])
    except OSError:
        pass
    return None


out['uid'] = read_uid()

# ① stat 钩子探针：stat("/system/bin/su") 被内核改写到 ksud（/data 文件系统），
#    设备号与 /system 不同 ⇒ 钩子生效且本 uid 在内核授权名单中。
try:
    su = os.stat('/system/bin/su')
    sh = os.stat('/system/bin/sh')
    out['stat_hook'] = bool(su.st_dev != sh.st_dev)
    out['ksud_dev'] = hex(su.st_dev)
    out['ksud_size'] = su.st_size
except OSError as e:
    out['stat_hook'] = False
    out['stat_err'] = e.errno

# ② reboot 超级调用通道（arm64 SYS_reboot=142），子进程隔离
mini = r'''
import ctypes, json
libc = ctypes.CDLL(None, use_errno=True)
buf = ctypes.create_string_buffer(b"/tmp/x\x00", 32)
ctypes.set_errno(0)
libc.syscall(142, 0xDEADBEEF, 0xCAFEBABE, 0, buf)
print(json.dumps({"reboot_errno": ctypes.get_errno(),
                  "buf_int": int.from_bytes(buf.raw[:4], "little")}))
'''
try:
    r = subprocess.run([sys.executable, '-c', mini], capture_output=True,
                       text=True, timeout=10)
    if r.returncode == 0:
        m = json.loads(r.stdout.strip().splitlines()[-1])
        out['reboot_errno'] = m['reboot_errno']
        v = m['buf_int']
        driver = v if (0 <= v < 1024 and m['buf_int'] != 0) else None
    else:
        out['reboot_errno'] = 'crash(%d)' % r.returncode
        driver = None
except Exception as e:
    out['reboot_errno'] = 'err:%s' % type(e).__name__
    driver = None

# ③ driver fd 扫描（独立于上面的写入结果）
if driver is None:
    try:
        for n in os.listdir('/proc/self/fd'):
            try:
                if 'ksu' in os.readlink('/proc/self/fd/' + n):
                    driver = int(n)
                    break
            except OSError:
                pass
    except OSError:
        pass
out['driver_fd'] = driver

# ④ 尝试 GRANT_ROOT 提权（同样在子进程里做，避免崩溃影响）
if driver is not None:
    mini2 = r'''
import ctypes, json, os
libc = ctypes.CDLL(None, use_errno=True)
fd = int(sys.argv[1])
ret = libc.ioctl(fd, 0x4B01, 0)
uid = None
for line in open('/proc/self/status'):
    if line.startswith('Uid'):
        uid = int(line.split()[1])
print(json.dumps({"ret": ret, "uid": uid}))
'''.replace('sys.argv', '__import__("sys").argv')
    try:
        r = subprocess.run([sys.executable, '-c', mini2, str(driver)],
                           capture_output=True, text=True, timeout=10)
        if r.returncode == 0:
            m = json.loads(r.stdout.strip().splitlines()[-1])
            out['grant_ret'] = m['ret']
            out['uid_after'] = m['uid']
            out['root'] = m['uid'] == 0
            if out['root']:
                try:
                    out['host_procs'] = len([p for p in os.listdir('/proc') if p.isdigit()])
                except OSError:
                    pass
        else:
            out['grant_err'] = 'crash(%d)' % r.returncode
            out['root'] = False
    except Exception as e:
        out['grant_err'] = type(e).__name__
        out['root'] = False
else:
    out['root'] = False

# ④-a 本机 root 服务通道（KSU 模块，127.0.0.1:47200 + token）——不依赖 adb
out['rootd'] = False
try:
    import base64 as _b64, socket as _sk
    tok = open('/root/.dsh/rb_token').read().strip()
    c = _sk.create_connection(('127.0.0.1', 47200), timeout=10)
    c.settimeout(15)
    c.sendall((tok + '\n' + _b64.b64encode(b'id -u').decode() + '\n').encode())
    buf = b''
    while b'__RB_END__' not in buf:
        ch = c.recv(4096)
        if not ch:
            break
        buf += ch
    c.close()
    lines = buf.decode('utf-8', 'replace').replace('__RB_END__', '').strip().splitlines()
    out['rootd'] = bool(lines) and lines[-1].strip() == '0'
    if out['rootd']:
        out['root'] = True
        out['backend'] = 'rootd'
except Exception as e:
    out['rootd_err'] = type(e).__name__

# ④-a-2 宿主侧 stat 钩子探测：容器 rootfs 里通常没有 /system/bin/su，
# 本地 stat 会得到 ENOENT；经已连通的 rootd 在宿主命名空间比较 su 与 sh 的设备号。
if out.get('rootd') and not out.get('stat_hook'):
    try:
        txt = rootd_exec("stat -c '%d' /system/bin/su /system/bin/sh 2>/dev/null")
        devs = [ln.strip() for ln in txt.splitlines() if ln.strip()]
        if len(devs) >= 2 and all(v.isdigit() for v in devs[:2]):
            out['stat_hook'] = devs[0] != devs[1]
            out['ksud_dev'] = hex(int(devs[0]))
            out['stat_hook_source'] = 'host-rootd'
            out.pop('stat_err', None)
    except Exception as e:
        out['stat_hook_err'] = type(e).__name__

# ④-b adb root 通道：KSU 3.x 已移除 reboot 超级调用，改由无线调试 su 提权
out['adb_root'] = False
try:
    r = subprocess.run(['/usr/bin/adb', 'devices'], capture_output=True, text=True, timeout=8)
    serial = None
    for line in r.stdout.splitlines()[1:]:
        f = line.split()
        if len(f) > 1 and f[1] == 'device':
            serial = f[0]
            break
    out['adb_serial'] = serial
    if serial:
        q = subprocess.run(['/usr/bin/adb', '-s', serial, 'shell', 'su', '-c', 'id -u'],
                           capture_output=True, text=True, timeout=25)
        last = (q.stdout + q.stderr).strip().splitlines()[-1:]
        out['adb_root'] = bool(last) and last[0].strip() == '0'
        if out['adb_root']:
            out['root'] = True
            if not out.get('rootd'):
                out['backend'] = 'adb'
except Exception as e:
    out['adb_err'] = type(e).__name__

# ⑤ Root 桥状态；不在线则自动拉起监督器（脱离进程组常驻）
def bridge_online():
    import socket as _s
    c = _s.socket(_s.AF_UNIX, _s.SOCK_STREAM)
    c.settimeout(3)
    c.connect(SOCK)
    c.sendall(b'{"op":"exec","cmd":"id -u"}\n')
    buf = b''
    while b'\n' not in buf:
        chunk = c.recv(4096)
        if not chunk:
            break
        buf += chunk
    c.close()
    resp = json.loads(buf.decode('utf-8', 'replace'))
    return resp.get('ok'), (resp.get('out') or '').strip()


try:
    ok, uid_out = bridge_online()
    out['bridge'] = 'online' if ok else 'stale'
    out['bridge_uid'] = uid_out
except Exception as e:
    out['bridge'] = 'offline'
    out['bridge_err'] = type(e).__name__
    # 自愈：拉起监督器（setsid 脱离，不随本进程退出）
    try:
        sup = subprocess.Popen(['/bin/sh', START],
                               stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, start_new_session=True)
        import time
        for _ in range(20):  # 最多等 40s（含提权重试）
            time.sleep(2)
            try:
                ok, uid_out = bridge_online()
                if ok:
                    out['bridge'] = 'online'
                    out['bridge_uid'] = uid_out
                    out.pop('bridge_err', None)
                    break
            except Exception:
                pass
            if sup.poll() is not None:  # 监督器已放弃，不再空等
                out['bridge_err'] = 'supervisor-exit'
                break
    except Exception as e2:
        out['bridge_err'] = 'respawn:' + type(e2).__name__

print(json.dumps(out))

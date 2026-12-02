#!/system/bin/sh
# KSU 模块 v1.1：开机常驻 127.0.0.1 root 命令通道（token 鉴权，只回环）
# 相对 v1.0：rootfs/uid 自动探测、审计日志、token 轮换、连接并发限制、状态文件
MODDIR=${0%/*}
BB=/data/adb/ksu/bin/busybox
D=/data/adb/dsh_rb
PORT=47200
LOG=$D/service.log

mkdir -p "$D"
chmod 700 "$D"
[ -s "$D/token" ] || "$BB" head -c 24 /dev/urandom | "$BB" base64 > "$D/token"
chmod 600 "$D/token"

# handler 每次开机同步一份，模块升级后立即生效
"$BB" cp -f "$MODDIR/rbd_handler.sh" "$D/handler.sh" 2>/dev/null
"$BB" cp -f "$MODDIR/restart.sh" "$D/restart.sh" 2>/dev/null
chmod 755 "$D/handler.sh" "$D/restart.sh" 2>/dev/null

# ---- 自动找容器 rootfs（换包名 / 工作资料也能命中）----
ROOTFS=""
for r in /data/data/*/files/runtime/rootfs /data/user/*/*/files/runtime/rootfs; do
  [ -d "$r/root" ] || continue
  if [ -x "$r/bin/bash" ] || [ -d "$r/opt/dsh" ] || [ -f "$r/root/.dsh/rb_token" ]; then
    ROOTFS=$r; break
  fi
done

write_status() {
  {
    echo "ts=$("$BB" date +%s)"
    echo "pid=$$"
    echo "port=$PORT"
    echo "rootfs=$ROOTFS"
    echo "handler=$("$BB" md5sum "$D/handler.sh" 2>/dev/null | "$BB" cut -d' ' -f1)"
    echo "token_md5=$("$BB" md5sum "$D/token" 2>/dev/null | "$BB" cut -d' ' -f1)"
    echo "version=$(grep -m1 '^version=' "$MODDIR/module.prop" 2>/dev/null | "$BB" cut -d= -f2)"
  } > "$D/status.tmp" 2>/dev/null && "$BB" mv -f "$D/status.tmp" "$D/status"
}

# ---- 把 token 同步进容器，容器内的桥靠它鉴权 ----
sync_token() {
  [ -n "$ROOTFS" ] || return 0
  uid=$("$BB" stat -c %u "$ROOTFS" 2>/dev/null)
  gid=$("$BB" stat -c %g "$ROOTFS" 2>/dev/null)
  [ -n "$uid" ] || uid=10251
  [ -n "$gid" ] || gid=10251
  mkdir -p "$ROOTFS/root/.dsh" 2>/dev/null
  "$BB" cp -f "$D/token" "$ROOTFS/root/.dsh/rb_token" 2>/dev/null
  chmod 600 "$ROOTFS/root/.dsh/rb_token" 2>/dev/null
  "$BB" chown "$uid:$gid" "$ROOTFS/root/.dsh/rb_token" 2>/dev/null
}

echo "$("$BB" date '+%F %T') service start v1.1 rootfs=${ROOTFS:-none}" >> "$LOG"
sync_token
write_status

i=0
while true; do
  i=$((i+1))
  # 每小时同步一次 token / 状态，防止容器重建后失联
  [ $((i % 1800)) -eq 0 ] && { sync_token; write_status; }
  # 日志别无限长
  sz=$("$BB" stat -c %s "$LOG" 2>/dev/null)
  [ -n "$sz" ] && [ "$sz" -gt 262144 ] && { "$BB" tail -n 200 "$LOG" > "$LOG.tmp"; "$BB" mv -f "$LOG.tmp" "$LOG"; }
  "$BB" nc -lk -s 127.0.0.1 -p $PORT -e "$D/handler.sh" >> "$LOG" 2>&1
  echo "$("$BB" date '+%F %T') nc exited $i, restart in 2s" >> "$LOG"
  sleep 2
done

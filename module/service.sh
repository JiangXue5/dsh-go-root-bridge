#!/system/bin/sh
# KSU 模块 v1.6.0：开机常驻 127.0.0.1 root 命令通道（token 鉴权，只回环）
# 目录规范：/data/adb/dsh/bridge 放运行状态，/data/adb/dsh/tmp 放临时文件
# 相对 v1.1：统一数据目录、开机迁移并清理历史遗留路径、状态文件加 layout 字段
MODDIR=${0%/*}
BB=/data/adb/ksu/bin/busybox
BASE=/data/adb/dsh
D=$BASE/bridge
TMPD=$BASE/tmp
PORT=47200
LOG=$D/service.log

# 单实例：已有 service.sh 在跑就直接退出，避免两个 nc 抢 47200
for p in $("$BB" ps -A -o pid,args | "$BB" grep -F "modules/dsh_rootbridge/service.sh" | "$BB" grep -v grep | "$BB" awk '{print $1}'); do
  [ "$p" = "$$" ] && continue
  "$BB" kill -0 "$p" 2>/dev/null && { echo "$("$BB" date '+%F %T') already running pid=$p, exit" >> "$D/service.log"; exit 0; }
done

# ---- 统一目录：旧版本散落在 /data/adb/dsh_rb 等位置，迁移后清掉 ----
mkdir -p "$D" "$TMPD" 2>/dev/null
chmod 700 "$BASE" "$D" "$TMPD" 2>/dev/null

[ -s "$D/token" ] || {
  for old in /data/adb/dsh_rb /data/adb/dshrb /data/adb/dsh_rootbridge /data/adb/dsh_rootd; do
    [ -s "$old/token" ] && "$BB" cp -f "$old/token" "$D/token" && break
  done
}
[ -s "$D/token" ] || "$BB" head -c 24 /dev/urandom | "$BB" base64 > "$D/token"
chmod 600 "$D/token" 2>/dev/null

# handler / restart 每次开机同步，模块升级后立即生效
"$BB" cp -f "$MODDIR/rbd_handler.sh" "$D/handler.sh" 2>/dev/null
"$BB" cp -f "$MODDIR/restart.sh" "$D/restart.sh" 2>/dev/null
"$BB" cp -f "$MODDIR/tidy.sh" "$D/tidy.sh" 2>/dev/null
chmod 755 "$D/handler.sh" "$D/restart.sh" "$D/tidy.sh" 2>/dev/null

# ---- 清理历史遗留（只动本插件自己产生的东西）----
tidy() {
  changed=0
  for old in /data/adb/dsh_rb /data/adb/dshrb /data/adb/dsh_rootbridge /data/adb/dsh_rootd; do
    if [ -d "$old" ]; then
      rm -rf "$old" 2>/dev/null && changed=1
      echo "$("$BB" date '+%F %T') tidy: removed $old" >> "$D/tidy.log"
    fi
  done
  for f in /data/local/tmp/.rb_upload.b64 /data/local/tmp/.rb_* /data/local/tmp/dsh_rb*; do
    if [ -e "$f" ]; then
      rm -rf "$f" 2>/dev/null && changed=1
      echo "$("$BB" date '+%F %T') tidy: removed $f" >> "$D/tidy.log"
    fi
  done
  # 临时目录里超过 1 天的残留
  find "$TMPD" -type f -mtime +1 -exec rm -f {} + 2>/dev/null
  sz=$("$BB" stat -c %s "$D/tidy.log" 2>/dev/null)
  [ -n "$sz" ] && [ "$sz" -gt 65536 ] && { "$BB" tail -n 100 "$D/tidy.log" > "$D/tidy.log.tmp"; "$BB" mv -f "$D/tidy.log.tmp" "$D/tidy.log"; }
  return $changed
}
tidy

# ---- 自动找容器 rootfs（换包名 / 工作资料也能命中）----
find_rootfs() {
  for r in /data/data/*/files/runtime/rootfs /data/user/*/*/files/runtime/rootfs; do
    [ -d "$r/root" ] || continue
    if [ -x "$r/bin/bash" ] || [ -d "$r/opt/dsh" ] || [ -f "$r/root/.dsh/rb_token" ]; then
      echo "$r"; return 0
    fi
  done
  return 1
}
ROOTFS=$(find_rootfs)

write_status() {
  {
    echo "ts=$("$BB" date +%s)"
    echo "pid=$$"
    echo "port=$PORT"
    echo "layout=$BASE"
    echo "rootfs=$ROOTFS"
    echo "handler=$("$BB" md5sum "$D/handler.sh" 2>/dev/null | "$BB" cut -d' ' -f1)"
    echo "token_md5=$("$BB" md5sum "$D/token" 2>/dev/null | "$BB" cut -d' ' -f1)"
    echo "version=$(grep -m1 '^version=' "$MODDIR/module.prop" 2>/dev/null | "$BB" cut -d= -f2)"
  } > "$D/status.tmp" 2>/dev/null && "$BB" mv -f "$D/status.tmp" "$D/status"
  chmod 600 "$D/status" 2>/dev/null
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

echo "$("$BB" date '+%F %T') service start v1.3 base=$BASE rootfs=${ROOTFS:-none}" >> "$LOG"
sync_token
write_status

i=0
while true; do
  i=$((i+1))
  # 每轮都对齐 token：容器重建 / 换包名 / 首次开机都不会失联
  [ -n "$ROOTFS" ] || ROOTFS=$(find_rootfs)
  [ -n "$ROOTFS" ] && sync_token
  # 每小时刷一次状态并顺手清理
  [ $((i % 1800)) -eq 0 ] && { write_status; tidy >/dev/null 2>&1; }
  # 日志别无限长
  sz=$("$BB" stat -c %s "$LOG" 2>/dev/null)
  [ -n "$sz" ] && [ "$sz" -gt 262144 ] && { "$BB" tail -n 200 "$LOG" > "$LOG.tmp"; "$BB" mv -f "$LOG.tmp" "$LOG"; }
  "$BB" nc -lk -s 127.0.0.1 -p $PORT -e "$D/handler.sh" >> "$LOG" 2>&1
  echo "$("$BB" date '+%F %T') nc exited $i, restart in 2s" >> "$LOG"
  sleep 2
done

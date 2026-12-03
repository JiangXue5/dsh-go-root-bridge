#!/system/bin/sh
# rootd 连接处理器：第 1 行 token，第 2 行 base64 命令，输出后跟 __RB_END__
# v1.3：新增 __RB_SYNC__ 自愈（token 失配时重推进容器）、审计/超时/输出上限
BB=/data/adb/ksu/bin/busybox
D=/data/adb/dsh/bridge
AUDIT=$D/audit.log
MAXOUT=8000000
mkdir -p "$D" 2>/dev/null
chmod 600 "$AUDIT" 2>/dev/null

cleanup() { [ -n "$TMP" ] && rm -f "$TMP"; }
# 顺手清掉 10 分钟以上的孤儿临时文件（被 kill 的连接留下的）
"$BB" find "$D" -name ".cmd.*" -mmin +10 -delete 2>/dev/null
trap cleanup EXIT INT TERM

# 找容器 rootfs（与 service.sh 同规则）
find_rootfs() {
  for r in /data/data/*/files/runtime/rootfs /data/user/*/*/files/runtime/rootfs; do
    [ -d "$r/root" ] || continue
    { [ -x "$r/bin/bash" ] || [ -d "$r/opt/dsh" ] || [ -f "$r/root/.dsh/rb_token" ]; } && { echo "$r"; return 0; }
  done
  return 1
}

sync_token() {
  r=$(find_rootfs) || { echo "none"; return 1; }
  uid=$("$BB" stat -c %u "$r" 2>/dev/null); gid=$("$BB" stat -c %g "$r" 2>/dev/null)
  [ -n "$uid" ] || uid=10251
  [ -n "$gid" ] || gid=10251
  mkdir -p "$r/root/.dsh" 2>/dev/null
  "$BB" cp -f "$D/token" "$r/root/.dsh/rb_token" 2>/dev/null
  chmod 600 "$r/root/.dsh/rb_token" 2>/dev/null
  "$BB" chown "$uid:$gid" "$r/root/.dsh/rb_token" 2>/dev/null
  echo "$r"
}

read -r tok
# 自愈：容器内的桥发现 token 失配时，可请求宿主重推一次（不返回 token 本身）
if [ "$tok" = "__RB_SYNC__" ]; then
  r=$(sync_token)
  echo "__RB_SYNCED__ $r"
  echo "$("$BB" date '+%F %T') sync request -> ${r}" >> "$AUDIT"
  exit 0
fi
if [ "$tok" != "$("$BB" cat "$D/token" 2>/dev/null)" ]; then
  echo "__RB_DENY__"
  echo "$("$BB" date '+%F %T') deny" >> "$AUDIT"
  exit 0
fi

read -r b64
[ -n "$b64" ] || { echo "__RB_EMPTY__"; exit 0; }

TMP=$D/.cmd.$$
printf '%s' "$b64" | "$BB" base64 -d > "$TMP" 2>/dev/null || {
  echo "__RB_BADB64__"; exit 0
}
chmod 600 "$TMP"

# 审计：时间 + 命令前 200 字符（换行压成空格）
echo "$("$BB" date '+%F %T') [$$] $("$BB" head -c 200 "$TMP" | "$BB" tr '\n' ' ')" >> "$AUDIT"
sz=$("$BB" stat -c %s "$AUDIT" 2>/dev/null)
[ -n "$sz" ] && [ "$sz" -gt 524288 ] && { "$BB" tail -n 300 "$AUDIT" > "$AUDIT.tmp"; "$BB" mv -f "$AUDIT.tmp" "$AUDIT"; }

if "$BB" timeout 300 "$BB" sh "$TMP" 2>&1 | "$BB" head -c $MAXOUT; then
  :
fi
echo "__RB_END__"

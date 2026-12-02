#!/system/bin/sh
# rootd 连接处理器：第 1 行 token，第 2 行 base64 命令，输出后跟 __RB_END__
# v1.2：审计日志、超时、输出上限、临时文件清理、错误分级
BB=/data/adb/ksu/bin/busybox
D=/data/adb/dsh/bridge
AUDIT=$D/audit.log
MAXOUT=8000000
mkdir -p "$D" 2>/dev/null

cleanup() { [ -n "$TMP" ] && rm -f "$TMP"; }
trap cleanup EXIT INT TERM

read -r tok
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

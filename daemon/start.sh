#!/bin/sh
# Root 桥监督器：守护进程异常退出后重启；连续秒退（多半是提权失败）就退避并停手，
# 避免在没有内核通道的设备上空转刷日志。
DIR="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
LOG="$DIR/daemon.log"
fails=0
while true; do
  start=$(date +%s)
  python3 "$DIR/daemon/daemon.py" >> "$LOG" 2>&1
  now=$(date +%s)
  echo "[supervisor] exit after $((now - start))s $(date)" >> "$LOG"
  if [ "$(wc -c < "$LOG" 2>/dev/null || echo 0)" -gt 262144 ]; then
    tail -n 200 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
  fi
  if [ $((now - start)) -lt 10 ]; then
    fails=$((fails + 1))
    [ "$fails" -ge 3 ] && { echo "[supervisor] give up after $fails quick failures" >> "$LOG"; exit 1; }
    sleep 5
  else
    fails=0
    sleep 2
  fi
done

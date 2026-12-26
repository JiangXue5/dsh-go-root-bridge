#!/bin/sh
# Root 桥监督器：常驻，daemon 退出就拉起；不会自己放弃（退避最长 60 秒），
# 这样模块装好、手机重启、容器重建之后都能自动恢复，不需要人工点按钮。
DIR="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
RUNDIR="${DSH_HOME:-/root/.dsh}/run"
mkdir -p "$RUNDIR" 2>/dev/null
chmod 700 "$RUNDIR" 2>/dev/null
LOG="$RUNDIR/rootbridge.log"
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
    [ "$fails" -gt 6 ] && fails=6
    sleep $((fails * 10))
  else
    fails=0
    sleep 3
  fi
done

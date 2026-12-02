#!/system/bin/sh
# 重启 rootd：先收掉旧 nc 与旧 service.sh，再拉起模块服务
BB=/data/adb/ksu/bin/busybox
SELF=$$
D=/data/adb/dsh/bridge
pat1='nc -lk -s 127.0.0.1'
pat2='modules/dsh_rootbridge/service.sh'
for pat in "$pat1" "$pat2"; do
  for p in $($BB ps -A -o pid,args | $BB grep -F "$pat" | $BB grep -v grep | $BB awk '{print $1}'); do
    [ "$p" = "$SELF" ] && continue
    $BB kill "$p" 2>/dev/null
  done
done
sleep 1
setsid $BB sh /data/adb/modules/dsh_rootbridge/service.sh >/dev/null 2>&1 &

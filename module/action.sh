#!/system/bin/sh
# KernelSU 模块卡片上的「操作」按钮：不重启也能当场拉起 rootd
MODDIR=${0%/*}
setsid sh "$MODDIR/service.sh" >/dev/null 2>&1 &
echo "dsh_rootbridge: rootd 已在后台启动（端口 47200）"

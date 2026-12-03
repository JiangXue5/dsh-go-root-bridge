#!/system/bin/sh
# 一次性目录规整：把历史遗留的 dsh 相关文件清掉，只保留 /data/adb/dsh/ 与 /data/adb/modules/dsh_rootbridge
BB=/data/adb/ksu/bin/busybox
BASE=/data/adb/dsh
D=$BASE/bridge
L=$D/tidy.log
mkdir -p "$BASE/tmp" "$D"
: >> "$L"; chmod 600 "$L" 2>/dev/null
chmod 700 "$BASE" "$D" "$BASE/tmp"
echo "== 清理前 ==" | tee -a "$L"
ls -ld /data/adb/*dsh* /data/local/tmp/*dsh* /data/local/tmp/.rb* 2>/dev/null | tee -a "$L"
for old in /data/adb/dsh_rb /data/adb/dshrb /data/adb/dsh_rootbridge /data/adb/dsh_rootd; do
  [ -s "$old/token" ] && [ ! -s "$D/token" ] && cp -f "$old/token" "$D/token" && chmod 600 "$D/token"
  [ -d "$old" ] && rm -rf "$old" && echo "removed $old" | tee -a "$L"
done
rm -rf /data/local/tmp/.rb_upload.b64 /data/local/tmp/.rb_* /data/local/tmp/dsh_rb* 2>/dev/null
chmod 600 "$L" 2>/dev/null
echo "== 清理后 ==" | tee -a "$L"
ls -ld /data/adb/*dsh* /data/local/tmp/*dsh* 2>/dev/null | tee -a "$L"
echo "== /data/adb/dsh 结构 ==" | tee -a "$L"
"$BB" find "$BASE" -maxdepth 2 | tee -a "$L"

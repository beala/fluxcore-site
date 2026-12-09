#!/bin/bash
# a double-tap of reset, done through the debugger: GPREGRET = UF2 mode, then a reset; mount the drive
/home/alex/workspace/MeshCore/tools/fsswitch_bench/ocd.sh -c 'halt' -c 'mww 0x4000051C 0x57' -c 'mww 0xE000ED0C 0x05FA0004' >/dev/null 2>&1
for i in $(seq 1 40); do
  D=$(lsblk -rno NAME,LABEL | awk '$2=="XIAO-SENSE"{print $1}')
  [ -n "$D" ] && udisksctl mount -b /dev/$D >/dev/null 2>&1 && [ -f /run/media/alex/XIAO-SENSE/CURRENT.UF2 ] && { echo "mounted /dev/$D"; exit 0; }
  sleep 0.5
done
echo "no drive"

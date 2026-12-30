#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# The release's system image with our initramfs, started in QEMU: a card
# with the phone's partition names stands for the eMMC, nothing else is of
# the phone. Does Ubuntu come up with no failed unit, and the rescue system
# where there is no Ubuntu?
#
#   mainline/tests/test-system-qemu.sh disk ROOTFS.img|empty DISK.qcow2
#   mainline/tests/test-system-qemu.sh run DISK.qcow2 RAMDISK.cpio.gz IMAGE
#
# ROOTFS.img: the release's, unpacked (zstd -d); it is left alone. IMAGE: a kernel
# built with EXTRA_FRAGMENTS="tests/qemu.fragment tests/qemu-system.fragment".
# DISK.qcow2 is not written to by "run". Needs qemu-system-aarch64,
# qemu-img, sfdisk, mkfs.ext4; some 10 GB for "disk".
set -euo pipefail
PATH=$PATH:/usr/sbin:/sbin
usage() { sed -n '9,10s/^# *//p' "$0" >&2; exit 2; }

disk() { # ROOTFS.img|empty DISK.qcow2
	local d
	d=$(mktemp -p "$(dirname "$2")")
	trap "rm -f '$d'" EXIT
	truncate -s 8G "$d"
	{
		echo "label: gpt"
		for i in $(seq 48); do
			case $i in 1) n=boot ;; 2) n=recovery ;; 3) n=vbmeta ;; *) n=t$i ;; esac
			echo "start=$((2048 + i * 256)), size=256, name=$n"
		done
		echo "start=131072, name=userdata"	# p49, as on the phone
	} | sfdisk -q "$d"
	[ "$1" = empty ] || dd if="$1" of="$d" bs=1M seek=64 conv=notrunc,sparse status=none
	qemu-img convert -c -m 4 -W -O qcow2 "$d" "$2"
}

run() { # DISK.qcow2 RAMDISK.cpio.gz IMAGE
	local w cmd
	set -m	# the pipe below in a process group of its own, to end it whole
	w=$(mktemp -d)
	trap "rm -rf '$w'" EXIT
	# the partition nvdata (calibration) fstab waits for; here it holds
	# what to ask the system, too long for the command line
	mkdir "$w/nv"
	cat > "$w/nv/ask" <<'ASK'
for i in $(seq 40); do s=$(systemctl is-system-running); case $s in running|degraded) break;; esac; sleep 3; done
. /etc/os-release; echo "ASK system $PRETTY_NAME, kernel $(uname -r)"
findmnt -no SOURCE,FSTYPE,OPTIONS / | sed 's/^/ASK root /'
systemctl --failed --no-legend --plain | sed 's/^/ASK failed /'
echo "ASK state $s"; sync; systemctl poweroff --force --force
ASK
	truncate -s 16M "$w/nv.img"
	printf 'label: gpt\nstart=2048, size=28672, name=nvdata\n' | sfdisk -q "$w/nv.img"
	mkfs.ext4 -q -d "$w/nv" -E offset=1048576 "$w/nv.img" 14M
	cmd="rdinit=/init console=tty0 console=ttyAMA0 loglevel=5 a13.charger=0 a13.build=0123456789abcdef"
	cmd="$cmd systemd.show_status=0 systemd.default_device_timeout_sec=35 fsck.repair=yes bdev_allow_write_mounted=1"
	# systemd's debug shell on the serial line runs "ask"
	cmd="$cmd systemd.debug_shell=ttyAMA0 systemd.mask=serial-getty@ttyAMA0.service"
	{
		for i in 25 15 15 15 15 15; do
			sleep $i
			printf '\n[ -e /run/ask ] || { [ -e /nvdata/ask ] && touch /run/ask && bash /nvdata/ask; }\n'
		done
		sleep "${TIMEOUT:-420}"
	} | timeout --foreground "${TIMEOUT:-420}" qemu-system-aarch64 -M virt,gic-version=3 -cpu cortex-a55 \
		-smp "${CPUS:-4}" -accel tcg,thread=multi -m 2048 -nographic -nodefaults -serial stdio -no-reboot -snapshot \
		-device sdhci-pci -drive if=none,id=e,file="$1",format=qcow2 -device sd-card,drive=e \
		-drive if=none,id=n,file="$w/nv.img",format=raw -device virtio-blk-device,drive=n \
		-kernel "$3" -initrd "$2" -append "$cmd" | stdbuf -oL tr -d '\r' > "${LOG:-$w/log}" &
	wait_for "${LOG:-$w/log}"
}

wait_for() { # LOG: until the system answered, the rescue is up, or time is up
	local l=$1
	for _ in $(seq "${TIMEOUT:-420}"); do
		sleep 1
		grep -aqE 'ASK state|a13: rescue: ' "$l" && break
		jobs -r | grep -q . || break
	done
	kill %% 2>/dev/null || true
	wait 2>/dev/null || true
	grep -aoE 'ASK (system|root|failed|state) .*|a13: (rescue: |switch to|[0-9]+ partitions).*' "$l" | cut -c1-160 || true
	if grep -aq 'ASK state running' "$l"; then echo "ok    Ubuntu is up, no failed unit"
	elif grep -aq 'a13: rescue: ' "$l"; then echo "ok    no Ubuntu on it: the rescue system"
	else echo "FAIL  neither Ubuntu nor the rescue system"; tail -n 15 "$l" | cut -c1-160; exit 1; fi
}

case ${1:-} in
disk) [ $# = 3 ] || usage; disk "$2" "$3" ;;
run) [ $# = 4 ] || usage; run "$2" "$3" "$4" ;;
*) usage ;;
esac

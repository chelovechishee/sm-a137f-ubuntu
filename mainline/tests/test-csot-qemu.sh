#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# The drivers of the CSOT panel (Novatek NT36672C: panel and touchscreen) in
# QEMU, against a chip and a DSI host made up in fake-a13-csot.c. This
# checks the drivers' logic, not the hardware: what the chip does is what
# Samsung's driver tells of it. Needs qemu-system-aarch64, dtc, cpio and
# the cross compiler; a kernel tree with the patches.
#
#   KERNEL_SRC=.../linux-7.3 O=.../build-qemu mainline/tests/test-csot-qemu.sh [FIRMWARE]
#
# FIRMWARE: the real file, if you have it (tools/a13-touch-fw); a made-up
# one of the same layout otherwise. SAMSUNG_PARAM: a13ve_nt36672c_csot_param.h
# of Samsung's kernel source: the panel's commands are compared with it.
set -euo pipefail
T=$(cd "$(dirname "$0")" && pwd)
R=$(cd "$T/../.." && pwd)
K=${KERNEL_SRC:-$R/src/linux-7.3}
O=${O:-$R/out/mainline/build-qemu}
CC=${CROSS_COMPILE:-aarch64-linux-gnu-}
W=$(mktemp -d)
trap 'rm -rf "$W"; rm -f "$K/drivers/gpu/drm/panel/fake-a13-csot.c"; git -C "$K" checkout -q drivers/gpu/drm/panel/Makefile' EXIT

if [ "${BUILD:-1}" = 1 ]; then
	cp "$T/fake-a13-csot.c" "$K/drivers/gpu/drm/panel/"
	git -C "$K" diff --quiet drivers/gpu/drm/panel/Makefile || { echo "$K: commit the panel's Makefile first" >&2; exit 1; }
	echo 'obj-y += fake-a13-csot.o' >> "$K/drivers/gpu/drm/panel/Makefile"
	KERNEL_SRC=$K O=$O WAYDROID=${WAYDROID:-0} EXTRA_FRAGMENTS="$T/qemu.fragment $T/qemu-debug.fragment" "$R/mainline/build-kernel.sh" > "$O.log" 2>&1 ||
		{ grep -E "error|not applied" "$O.log"; tail -3 "$O.log"; exit 1; }
fi

mkdir -p "$W/rd/lib/firmware/tsp_novatek"
"${CC}gcc" -static -O1 -Wall -o "$W/rd/init" "$T/nt36672c-test.c"
if [ -n "${1:-}" ]; then cp "$1" "$W/rd/lib/firmware/tsp_novatek/nt36672_a13ve_csot.bin"
else python3 -I "$T/fake-nt36672c-fw.py" "$W/rd/lib/firmware/tsp_novatek/nt36672_a13ve_csot.bin"; fi
(cd "$W/rd" && find . | cpio -o -H newc -R 0:0 --quiet) > "$W/rd.cpio"

M=(-M virt,gic-version=3 -cpu cortex-a55 -smp 2 -m 768 -nographic -nodefaults -serial stdio -no-reboot)
qemu-system-aarch64 "${M[@]}" -M dumpdtb="$W/virt.dtb" > /dev/null 2>&1
{
	dtc -q -I dtb -O dts "$W/virt.dtb"
	cat <<'DTS'
/ {
	fake_spi: fake-spi {
		compatible = "test,fake-nt36672c-spi";
		#address-cells = <1>;
		#size-cells = <0>;
		interrupt-controller;
		#interrupt-cells = <1>;

		touchscreen@0 {
			compatible = "novatek,nt36672c-ts";
			reg = <0>;
			spi-max-frequency = <9600000>;
			interrupts-extended = <&fake_spi 0>;
			firmware-name = "tsp_novatek/nt36672_a13ve_csot.bin";
			touchscreen-size-x = <1080>;
			touchscreen-size-y = <2408>;
			panel = <&panel>;
			post-init-providers = <&panel>;
		};
	};

	vddi: regulator-vddi { compatible = "regulator-fixed"; regulator-name = "vddi"; gpio = <&fake_dsi 1 0>; enable-active-high; regulator-boot-on; };
	vsp: regulator-vsp { compatible = "regulator-fixed"; regulator-name = "vsp"; gpio = <&fake_dsi 2 0>; enable-active-high; regulator-boot-on; };
	vsn: regulator-vsn { compatible = "regulator-fixed"; regulator-name = "vsn"; gpio = <&fake_dsi 3 0>; enable-active-high; regulator-boot-on; };

	fake_dsi: fake-dsi {
		compatible = "test,fake-dsi";
		#address-cells = <1>;
		#size-cells = <0>;
		gpio-controller;
		#gpio-cells = <2>;

		panel: panel@0 {
			compatible = "samsung,a13ve-csot-nt36672c";
			reg = <0>;
			reset-gpios = <&fake_dsi 0 1>;
			vddi-supply = <&vddi>;
			vsp-supply = <&vsp>;
			vsn-supply = <&vsn>;
		};
	};
};
DTS
} | dtc -q -I dts -O dtb -o "$W/test.dtb" -

# the parts are independent: a QEMU each, all at once
run() { # PART
	timeout "${TIMEOUT:-300}" qemu-system-aarch64 "${M[@]}" -kernel "$O/arch/arm64/boot/Image" -initrd "$W/rd.cpio" \
		-dtb "$W/test.dtb" -append "console=ttyAMA0 rdinit=/init panic=-1 oops=panic part=$1" \
		< /dev/null | tr -d '\r' > "$O.$1.log" || true
}
PARTS=${PARTS:-touch panel trouble cycles}
for p in $PARTS; do run "$p" & done
wait
fail=0
for p in $PARTS; do
	echo "== $p"
	grep -E "^(ok|FAIL|RESULT|     )" "$O.$p.log" || true
	grep -q "^RESULT .* 0 failed" "$O.$p.log" || { echo "FAIL $p (the whole log: $O.$p.log)"; fail=1; }
	# what the kernel itself found wrong: lockdep, KASAN, sleeping in atomic...
	if grep -nE "WARNING|BUG|KASAN: |INFO: (possible|task|trying)|Oops|Call trace|Kernel panic" "$O.$p.log"; then
		echo "FAIL $p: the kernel's own checks (the whole log: $O.$p.log)"; fail=1
	fi
done
case " $PARTS " in *" panel "*)
	[ -z "${SAMSUNG_PARAM:-}" ] || python3 -I "$T/compare-csot-dsi.py" "$SAMSUNG_PARAM" "$O.panel.log" || fail=1 ;;
esac
exit $fail

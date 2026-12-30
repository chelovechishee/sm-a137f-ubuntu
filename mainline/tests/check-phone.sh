#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
# What of the panel, the touchscreen and the battery runs, as root on the
# phone: in the rescue system (telnet 172.16.42.1) or in Ubuntu. Only reads.
s() { printf '\n== %s\n' "$1"; }
s "kernel"; uname -r -v; tr '\0' '\n' < /proc/device-tree/model; echo
s "the panel whose device tree the wrapper chose"
tr '\0' ' ' < "$(find /proc/device-tree/ -name compatible -path '*panel@0*' | head -n1)"; echo
s "display"; dmesg | grep -iE "simpledrm|mediatek-drm|panel-|Initialized" | tail -n 15
s "touchscreen"; dmesg | grep -iE "nt36672c|hx83112f" | tail -n 15
grep -iE -A4 "novatek|himax" /proc/bus/input/devices | grep -E "Name|Handlers"
grep -iE "nt36672c|hx83112f" /proc/interrupts
s "battery"
for f in capacity status temp voltage_now; do
	printf '%s %s\n' $f "$(cat /sys/class/power_supply/sm5714-battery/$f 2>/dev/null)"
done
s "what the kernel complains of"
dmesg | grep -E "WARNING:|BUG:|Oops|timed out|TX-free events missing" | cut -c1-160 | tail -n 20

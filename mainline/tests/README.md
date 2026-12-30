# Tests, and what they gave

The tests of the CSOT parts (Novatek NT36672C), of Wi-Fi and of the whole
system image. The results are of 29 and 30 December 2026: a PC (x86-64,
Debian 13, QEMU) and **one** phone, an SM-A137F with the CSOT panel that
had stock firmware A137FXXSCEZB1. Nothing here was tried on a phone with
the BOE panel.

## On a PC

| Test | What it asks | Result |
|---|---|---|
| `test-wrapper-lcd.sh` | does the wrapper read the panel's ID out of LK's device tree, and never past a broken one? | 16 of 16 cases |
| `test-wrapper-qemu.sh BOOT.img` | started as LK starts it, does the wrapper put the right DTB, LK's own and the kernel where they belong? | 4 of 4 starts |
| `test-touch-fw.py` | does `tools/a13-touch-fw` find both touchscreen firmwares in a stock kernel, and refuse a damaged one? | all cases |
| `test-csot-qemu.sh` | the panel's and the touchscreen's drivers against a made-up chip and DSI host, with lockdep and KASAN: firmware load, ten fingers, broken reports, the chip's own reset, 25 power cycles of the panel while reports come in | 55 of 55 checks; the panel's 378 commands to turn on and 4 to turn off are Samsung's |
| `test-system-qemu.sh` | does the release's system image come up with our initramfs, and the rescue system where there is no Ubuntu? | both do: `systemctl is-system-running` says "running", no failed unit (the unchanged 1.0.0 image) |

All 183 patches apply to Linux 7.3 in order; `checkpatch.pl --strict` has
nothing to say about 0183.

The made-up chip does what Samsung's driver tells of the real one: these
tests check the drivers' logic, not the hardware.

## On the phone

`check-phone.sh` prints what runs, in the rescue system or in Ubuntu;
`tools/touch-paint.c` draws under the fingers. The first two starts were
from the recovery partition, with Android still in `boot`.

| What | Result |
|---|---|
| The panel's ID from LK | read; the wrapper chose `samsung,a13ve-csot-nt36672c` |
| simpledrm (`initcall_blacklist=mtk_drm_init`) | picture as LK left it |
| Touchscreen | firmware version 0x04 running after 0.4 s; dots under the finger up to all four edges (x 8-1073 of 1079, y 10-2334 of 2407 touched) |
| mediatek-drm and the panel driver | takes the picture over with no error in the log; clean to the eye |
| Several fingers | four at once |
| Screen off and on | five times in a row; the touchscreen loads its firmware anew each time and works after it |
| Backlight | dims and comes back |
| `install.sh --from-rescue` | 59 of 59 pieces and the boot partition written, read back and the same; Ubuntu 26.04 starts, first run done |
| The kernel in `recovery` as the way back | written, not needed yet |

Not tried on this phone: calls, sound, the cameras, the way back to
Android. No ear detection with this panel yet.

Seen on the way: the first run's **Time Zone** page was wider than the
screen, its "Next" button outside to the right. Dragging the window to the
left by its title bar, or turning the phone on its side, helped (which of
the two was not noted).

## Wi-Fi on the phone

`test-wifi-phone.py` counts the broadcast frames that arrive and sends
bursts of frames; both faults below show in it. The access point was a
FRITZ!Box 7590 on channel 44 (5 GHz), about -67 dBm unless said otherwise.

### Broadcast frames were lost (patch 0183)

The MAC gave group frames as 802.3 (`mt6768_rxpath`: "802.3"), and
mac80211 drops those without a station. The driver counts them as passed
up, so `a13-wifi-watchdog` sees nothing wrong. Other devices then get no
answer to their ARP requests for the phone; it is reachable only while
they still know its address.

| | broadcast frames in the network stack |
|---|---|
| without the patch, 12 s | 0 |
| translation off, 10 s | 22 |
| turned off at the start only, two hours after a cold boot | 3, then 12628 lost: the firmware had written the register anew (`DMA_DCR0` 0x014b1080) |
| the patch as it is, after a cold boot | 52, none lost |
| the firmware's value put back by hand, three times | off again within 0.25 s each time, 1 frame lost in all |

20 ARP requests sent as broadcast from another device: 14 answered with
the patch at -91 dBm; 0 of 10 before it at -81 dBm.

What makes the firmware write the register is not known. Power save on and
off, a scan, Bluetooth off and on and a new Wi-Fi device did not.

### Sending stopped after bursts ("TX-free events missing for 10 s")

Every run: Wi-Fi made anew, then up to 4 rounds of 5 bursts of 20 frames
with 300 bytes, each round followed by pings. A run ends at the first
round nothing comes back from; frames then stay in the device for good.

| module parameters | rounds passed | frames held at the end |
|---|---|---|
| the driver's own (80 MHz) | 0, 2, 0, 0 and 2 of 4 | 101, 68, 103, 80, 58 |
| `mt6768_rate=0` | 4, 4 of 4, but 85 % of the frames failed at first | 0 |
| `mt6768_data=1 mt6768_data_rate=128` (VHT MCS 0, 80 MHz) | 4 of 4 | 0 |
| `mt6768_data=1 mt6768_data_rate=75` | 4, 4 of 4 | 0 |
| at most 1, 2 or 3 frames in the device at a time (a trial, not kept) | 0 or 1 of 4 | 1-3 |
| `mt6768_ht_off=9` (20 MHz, no LDPC) | 4 of 4 | 0 |

With `mt6768_ht_off=9` also 15 bursts of 20 x 100, 64 x 1400 and 200 x
1400 bytes, 5 of 5 pings after each, TCP at 25 Mbit/s for 12 s, and no
stall in the two hours after it. `20-a13-20mhz.conf` sets it at every
start.

On a weak link the driver's own settings do not stall either:
`test-wifi-phone.py`, bursts of up to 200 frames, in turn

| `mt6768_ht_off` | signal | sent at | stalls |
|---|---|---|---|
| 1 (the driver's own) | -87 dBm | HT MCS 1, 20 MHz | 0 |
| 9 | -80 dBm | HT MCS 3, 20 MHz | 0 |
| 1 (the driver's own) | -75 dBm | HT MCS 3, 20 MHz | 0 |
| 9 | -79 dBm | HT MCS 5, 20 MHz | 0 |

There the rate control picks 20 MHz rates by itself. So it takes a good
signal to see the fault. The cause is not known; as a fixed low rate does
not stall at 80 MHz either, it is not the width alone.

Neither helped nor hurt: power save, the WMM queue, the size of the frames.

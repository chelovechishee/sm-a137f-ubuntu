# The mainline kernel on the SM-A137F

Samsung's 4.19 kernel ran Ubuntu 24.04 on the phone at first, but it is a
vendor kernel: MediaTek's display, modem and Wi-Fi stacks, no updates.
This is the way to mainline Linux 7.3, which the phone runs now (Ubuntu
26.04, see the top README). 7.3 itself has nothing of the MT6768: of its
neighbours only the MT6765's clocks and pins, and the MT6358 PMIC.

The code here is our own. Facts about the hardware (registers, clock
tables, what the vendor driver writes) come from Samsung's 4.19 source for
this phone and from the device tree LK hands to it; other people's mainline
work on the MT6768 was not copied.

## Status

| Stage | What | Status |
|---|---|---|
| 0 | 7.3 started by our wrapper from LK; 8 cores, about 3.4 of 4 GB; the screen: LK's framebuffer through simpledrm (console, GDM); console also in ramoops; the TOPRGU watchdog | **works** |
| 1 | clocks (our driver), eMMC (MSDC0, HS400 at 192 MHz; it steps down to HS200, then High Speed, when a tuning fails), USB device port (MUSB + T-PHY: RNDIS network, ACM console); Ubuntu from userdata (26.04 now, `KERNEL=mainline` of `image/build-rootfs.sh`) | **works** |
| 2 | pins (our pinctrl driver), the PMIC wrapper and the MT6358: keys (Power, Volume Down; Volume Up on the SoC's keypad), the RTC, powering off, the hardware reset by Power + Volume Down | **works** |
| 2 | touch (Himax HX83112F on SPI4, our zero-flash driver: firmware loaded at every power-on) | **works** |
| 2, 3 | the other panel Samsung builds in, CSOT's on a Novatek NT36672C: display and touch, chosen at every start | **works** on one phone; no ear detection |
| 2 | battery and charger (SM5714: our charger and fuel gauge drivers), the backlight (KTZ8864) | **works** |
| 3 | display (mediatek-drm: OVL0, RDMA0, DSI0, the BOE panel on the HX83112F), GPU (Mali-G52 on Panfrost), sound (the MT8183's AFE, the MT6358, our AW88230 driver, calls), thermal, CPU frequency scaling and idle, suspend to idle | **works** |
| 3 | Wi-Fi (mt76's MT7663 over our CONNSYS driver) and Bluetooth (our HCI driver over CONNSYS) | **works**; 5 GHz connects but far weaker than 2.4 GHz |
| 3 | proximity (the touchscreen's ear detection), the vibrator (the MT6358's VIBR LDO, regulator-haptic), the PA's temperature | **works** |
| 3 | the PMIC's temperature (its table in 10 C steps now: one step overflowed the lookup) | **built**, not yet tried on the phone |
| 3 | the torch (the SM5714's flash LED, an LED class device): over I2C the chip did not keep the torch mode; by its enable pin, as Samsung's kernel, with up to three tries | **works** |
| 3 | the cameras: the front S5K4HAYX and the rear S5KJN1 (at 695.5 MHz) over CSI-2; raw frames through SENINF and CAMSV (our driver) into libcamera's software ISP; the rear lens's focus motor (Fitipower FP5529, our driver) for libcamera's contrast autofocus; no flash, no hardware ISP | **works** |
| 3 | the microSD slot (MSDC1, high speed, FAT and exFAT) | **built**, booted; a card not yet tried |
| 3 | the accelerometer (ST's LIS2DLC12, bit-banged SPI) and the magnetometer (AKM's AK09918C on I2C7), both powered by GPIO178 (the switch Samsung's sensor hub firmware raises); the accelerometer's wake-up and tilt events on INT1 (GPIO2) wake the system: lift to wake | **works** |
| 3 | the GNSS receiver of CONNSYS (its stream, the LNA, the co-clock): Samsung's `mnld` from `/vendor` boots the receiver's DSP and reads NMEA | **works** in part: satellites seen, no position fix yet |
| 3 | system sleep through the SPM (its firmware image chosen by LK's DRAM type) | **built**, inert by default (mode 0); not yet run through on the phone |
| 3 | the RTC's power-on alarm (an alarm set at power-off powers the phone on) | **built**, booted; a power-on by the alarm not yet tried |
| 3 | USB OTG: the SM5714's Type-C port (CC only, our driver), VBUS out from the charger, MUSB dual role | **built**, booted (the port as a device works as before); host mode not yet tried |
| 4 | the modem (our CCCI driver) with a13-mdinit, a13-ril, a13-speechd: calls (by CS fallback to 2G/3G; no VoLTE) and SMS; mobile data needs a network device on the CLDMA | **works**, data not yet |

## Building and booting

```bash
mainline/build-kernel.sh                 # src/linux-7.3 + patches/, configs/a13.fragment + a13.fragment.waydroid
O=out/mainline/build mainline/build-kernel.sh    # the same, the objects out of the tree
mainline/make-boot.sh boot/initramfs out/mainline/recovery.img   # Ubuntu from userdata
PART=boot KERNEL_SRC=out/mainline/build mainline/make-boot.sh boot/initramfs out/mainline/boot.img
DEBUG=1 PART=boot mainline/make-boot.sh boot/initramfs out/mainline/boot-debug.img
```

`build-kernel.sh` makes `src/linux-7.3` from the 7.3 tarball and applies
`patches/` the first time; an older tree needs the newer patches applied
by hand (`git am`), and the script warns when the last one is missing.
`WAYDROID=0` leaves `a13.fragment.waydroid` (binder, netfilter, 32-bit
programs for Waydroid) out. The phone's daily image is `PART=boot`
without `DEBUG`: a quiet command line with the boot splash, an oops
reboots the phone (`DEBUG=1`: every message on the screen and in
ramoops, an oops leaves it running).

`make-boot.sh` with no argument packs `initramfs-phase0` (a report on screen,
then a restart), `initramfs-phase1` checks the eMMC read-only and serves a
shell (telnet on 172.16.42.1, USB only); `boot/initramfs` is the 4.19
boot's own and boots Ubuntu.

While mainline was the experiment, its image went to the **recovery**
partition and Samsung's kernel stayed in `boot`: power the phone off with
the USB cable in, then hold Volume Up + Power to start mainline; any
restart from it came back to Samsung's kernel. Now the root is Ubuntu
26.04, whose systemd no longer runs on 4.19, and mainline is in `boot`
too (`PART=boot`, without the recovery DTBO); recovery keeps an earlier
mainline image to fall back to. A root that does not boot falls to the
initramfs's rescue, which writes userdata and boot again
(`scripts/write-partition.sh`). Never `reboot recovery` from Samsung's kernel: it leaves
that reason in RAM (`sec_debug`'s last reboot reason), mainline does not
overwrite it, and LK starts recovery again and again (the way out: Download
mode, Volume Up + Volume Down with the cable, and flashing the stock
recovery back).

### The wrapper

LK applies Samsung's board overlay to the DTB of the image and fixes it
up; a mainline DTB would not survive that, and LK would not boot without
one. So the image keeps the stock DTB (and, for recovery, the stock
recovery DTBO) for LK, and LK starts `wrapper/wrapper.S` as the kernel: it
copies the 7.3 Image to 0x50000000 and our DTB to 0x4fe00000 and starts the
kernel with that DTB. The ramdisk stays where LK puts it (0x47c80000);
`make-boot.sh` writes its place, size and the command line into our DTB.
First of all the wrapper copies LK's own DTB (which LK passes in x0) to
0x4fd00000, reserved in our DTB as `lk-dtb`: it holds LK's copy of the
efuse (`/chosen/atag,devinfo`), the only one Linux can read on this SoC
(the thermal calibration, nvmem `lk-devinfo`).

Samsung builds the phone with one of two panels, and the wrapper holds a
DTB for each: `mt6768-samsung-a13ve.dtb` (BOE, Himax HX83112F) and
`mt6768-samsung-a13ve-csot.dtb` (CSOT, Novatek NT36672C). LK reads the
panel's ID and puts it on the command line in its own DTB
(`lcdtype=0x4b6230` or `0x4bf240`); `wrapper/lcd.c` looks for it there and
the wrapper copies that DTB. Without a readable `lcdtype=` it is the BOE
one, as before. `LCD=boe` or `LCD=csot` of `make-boot.sh` does not ask.

### Debugging

The console also goes to ramoops at 0x4d010000, where Samsung's kernel
keeps its own, with the same sizes: after a restart into Samsung's kernel,
systemd-pstore saves mainline's console as
`/var/lib/systemd/pstore/console-ramoops-0`. The region comes back from a
warm reset with a bit flipped here and there, which cost whole records
when it hit a header: the records carry Reed-Solomon code
(`ramoops.ecc=16`), and a mended one says so at its end ("ECC: N
Corrected bytes").

## Patches

`patches/` on top of Linux 7.3, in order: bindings before the drivers that
use them, drivers before the device trees. 0001-0014 are stages 0-2;
0015-0025 the bindings of the rest, 0026-0070 the drivers, 0071-0084 the
device trees; 0085-0094 are fixes and small parts that came later;
0095-0129 the cameras, 0130-0131 the microSD slot. After that, by topic:
0132-0134 Wi-Fi asleep, 0135-0141 the motion sensors, 0142-0146 GPS over
CONNSYS, 0147-0151 the SPM's system sleep, 0152-0157 the accelerometer's
events (lift to wake), 0158-0161 the rear camera's focus motor, 0162-0163
the eMMC in HS400, 0164 the frame that woke the system, 0165-0168 the
RTC's power-on alarm, 0169-0174 USB OTG, 0175 where the device trees'
data come from, 0178-0182 the CSOT panel and its touchscreen, 0183
Wi-Fi's broadcast frames. Every patch that carries values from Samsung's
GPL source or from the stock boot log names them in `Data-Source:` lines.

| # | Patch |
|---|---|
| 0001 | arm64: dts: mediatek: add MT6768 and the Samsung Galaxy A13 (SM-A137F) |
| 0002 | clk: mediatek: add the MT6768's basic clocks |
| 0003 | phy: mediatek: tphy: optionally force the session valid in device mode |
| 0004 | arm64: dts: mediatek: mt6768: clocks, eMMC and USB; enable them on the A13 |
| 0005 | pinctrl: mediatek: add the MT6768 pin controller |
| 0006 | soc: mediatek: pwrap: add the MT6768 |
| 0007 | mfd: mt6358: ack the interrupt the PMIC wrapper latched |
| 0008 | mfd: mt6397: power off with the MT6358's power hold |
| 0009 | Input: mtk-pmic-keys: the MT6358's long-press reset bits |
| 0010 | rtc: mt6397: optionally count the years from 1968 |
| 0011 | arm64: dts: mediatek: mt6768: pins, the PMIC and the keys |
| 0012 | arm64: dts: mediatek: a13ve: the framebuffer is XRGB8888 |
| 0013 | Input: add the Himax HX83112F touchscreen |
| 0014 | arm64: dts: mediatek: mt6768: SPI4 and the A13's touchscreen |
| 0015 | dt-bindings: mediatek: mt6768: clocks, resets and power domains |
| 0016 | dt-bindings: mediatek: mt6768: timer, I2C, SPI, AUXADC, thermal and GPU |
| 0017 | dt-bindings: display: mediatek: the MT6768's display path |
| 0018 | dt-bindings: display: panel: the Himax HX83112F panel of the Galaxy A13 |
| 0019 | dt-bindings: input: mediatek,pmic-keys: wakeup-event-action |
| 0020 | dt-bindings: mfd: ti-lmu: the Kinetic KTZ8864 |
| 0021 | dt-bindings: nvmem: MediaTek LK's efuse table (lk-devinfo) |
| 0022 | dt-bindings: sound: mediatek: the MT6768's audio front end and sound card |
| 0023 | dt-bindings: sound: awinic,aw88395: add the AW88230 |
| 0024 | dt-bindings: soc: mediatek: the MT6768's CONNSYS |
| 0025 | dt-bindings: soc: mediatek: the MT6768's modem (CCCI) |
| 0026 | clk: mediatek: mt6768: mfgcfg, mmsys and audsys; infracfg_ao's resets |
| 0027 | clk: mediatek: mt6768: the CPU clusters' clocks |
| 0028 | pmdomain: mediatek: leave an always-on domain on when removing it |
| 0029 | pmdomain: mediatek: add the MT6768 |
| 0030 | watchdog: mtk_wdt: also stop a running watchdog nobody opened in suspend |
| 0031 | watchdog: mtk_wdt: add the MT6768 |
| 0032 | Input: mtk-pmic-keys: wakeup-event-action |
| 0033 | usb: musb: disarm the wake-up interrupt for a sleep that may not use it |
| 0034 | nvmem: MediaTek LK's efuse table |
| 0035 | thermal/drivers/mediatek: auxadc_thermal: add the MT6768 |
| 0036 | cpufreq: mediatek: add the MT6768 |
| 0037 | soc: mediatek: regulator-coupler: the MT6768 |
| 0038 | drm/panfrost: optionally unprepare the clocks in runtime suspend |
| 0039 | drm/panfrost: add the MT6768 |
| 0040 | mfd: ti-lmu: take the chip's ID from the match data |
| 0041 | leds: lm36274: start from the bootloader's brightness |
| 0042 | soc: mediatek: mmsys: add the MT6768 |
| 0043 | soc: mediatek: mutex: add the MT6768 |
| 0044 | soc: mediatek: mutex: mtk_mutex_clear(); no mutex before the driver binds |
| 0045 | drm/mediatek: ovl: mask the interrupt until vblank is on |
| 0046 | drm/mediatek: dsi: take over the video mode a bootloader left running |
| 0047 | drm/mediatek: dsi: stop the output after a command timed out |
| 0048 | drm/mediatek: dsi: a lane rate the device asks for |
| 0049 | drm/mediatek: dsi: add the MT6768 |
| 0050 | drm/mediatek: wait for the mutex's driver; start from an empty mutex |
| 0051 | drm/mediatek: optionally start the mutex once the output is on |
| 0052 | drm/mediatek: physical addresses where no IOMMU is described |
| 0053 | drm/mediatek: add the MT6768 |
| 0054 | drm/panel: add the Himax HX83112F panel of the Galaxy A13 |
| 0055 | Input: himax_hx83112f: follow the panel |
| 0056 | ASoC: mediatek: common: no pointer for a hostless front end |
| 0057 | ASoC: mediatek: mt8183: the PCM interfaces' rates are 2-bit fields |
| 0058 | ASoC: mediatek: mt8183: gate the clocks outside cache-only mode |
| 0059 | ASoC: mediatek: mt8183: add the MT6768's front end |
| 0060 | ASoC: mediatek: mt8183: debugfs for the registers of a call's path |
| 0061 | ASoC: mediatek: mt8183: a call's voice to I2S1 too |
| 0062 | ASoC: mt6358: the handset's gain after power-up; the ADCs' RC tuning |
| 0063 | ASoC: codecs: add the Awinic AW88230 |
| 0064 | ASoC: mediatek: the MT6768 sound card with the MT6358 |
| 0065 | power: supply: add the SM5714 charger |
| 0066 | power: supply: add the SM5714 fuel gauge |
| 0067 | soc: mediatek: add the CONNSYS driver |
| 0068 | Bluetooth: btmtkconnsys: the Bluetooth controller of MediaTek's CONNSYS |
| 0069 | wifi: mt76: mt7615: the MT6768's built-in WMAC |
| 0070 | soc: mediatek: add the MT6768's modem (CCCI) |
| 0071 | arm64: dts: mediatek: mt6768: the I2C controllers |
| 0072 | arm64: dts: mediatek: a13ve: give Samsung's memory pools back |
| 0073 | arm64: dts: mediatek: a13ve: the SM5714 charger and fuel gauge |
| 0074 | arm64: dts: mediatek: a13ve: the backlight |
| 0075 | arm64: dts: mediatek: mt6768: the GPU and its power domains |
| 0076 | arm64: dts: mediatek: mt6768: the display path; the A13's panel |
| 0077 | arm64: dts: mediatek: mt6768: the audio front end; the A13's sound |
| 0078 | arm64: dts: mediatek: mt6768: CPU frequency scaling |
| 0079 | arm64: dts: mediatek: mt6768: the system timer and CPU idle |
| 0080 | arm64: dts: mediatek: mt6768: thermal |
| 0081 | arm64: dts: mediatek: mt6768: CONNSYS; Wi-Fi and Bluetooth on the A13 |
| 0082 | arm64: dts: mediatek: mt6768: the modem |
| 0083 | arm64: dts: mediatek: a13ve: the power key wakes on its press |
| 0084 | arm64: dts: mediatek: mt6768: SPI5; the A13's accelerometer |
| 0085 | usb: gadget: u_serial: drop TX while the ACM host has the port closed |
| 0086 | nvmem: mtk-lk-devinfo: log LK's boot information once |
| 0087 | soc: mediatek: pwrap: the MT6768's second interrupt set |
| 0088 | power: supply: sm5714_charger: the flash LED as a torch |
| 0089 | arm64: dts: mediatek: a13ve: the vibrator |
| 0090 | arm64: dts: mediatek: a13ve: the torch |
| 0091 | Input: himax_hx83112f: the firmware's ear detection as an IIO proximity channel |
| 0092 | arm64: dts: mediatek: a13ve: the magnetometer |
| 0093 | arm64: dts: mediatek: a13ve: the accelerometer on bit-banged SPI |
| 0094 | arm64: dts: mediatek: a13ve: the PMIC's ADC; the PMIC and PA temperatures |
| 0095 | dt-bindings: clock: mediatek,mt6768: the camera subsystem's gates |
| 0096 | clk: mediatek: mt6768: add the camera subsystem's gates |
| 0097 | pmdomain: mediatek: mt6768: the camera's power domain |
| 0098 | arm64: dts: mediatek: mt6768: the camera subsystem's clocks |
| 0099 | dt-bindings: regulator: add the Samsung S2MPB03 |
| 0100 | regulator: add the Samsung S2MPB03 camera power chip |
| 0101 | dt-bindings: media: i2c: add the Samsung S5K4HAYX |
| 0102 | media: i2c: add a Samsung S5K4HAYX driver that identifies the sensor |
| 0103 | arm64: dts: mediatek: a13ve: the cameras' power chip and two sensors |
| 0104 | dt-bindings: media: add the MediaTek MT6768 camera's raw path |
| 0105 | media: mediatek: add an MT6768 SENINF and CAMSV raw capture driver |
| 0106 | arm64: dts: mediatek: mt6768: the camera's raw path |
| 0107 | media: mediatek: mt6768-cam: the DMA's frame buffer control, an interrupt guard |
| 0108 | pmdomain: mediatek: release a bus protection that was not acknowledged |
| 0109 | clk: mediatek: mt6768-cam: open the gates the CAM domain's power-off waits on |
| 0110 | media: mediatek: mt6768-cam: the packer mode each format needs |
| 0111 | media: mediatek: mt6768-cam: start and stop CAMSV in the vendor's order |
| 0112 | media: mediatek: mt6768-cam: RAW14 as the default format |
| 0113 | media: mediatek: mt6768-cam: run the generator past the TG's window, RAW8 as the default |
| 0114 | media: mediatek: mt6768-cam: the FBC off by default |
| 0115 | dt-bindings: media: samsung,s5k4hayx: the CSI-2 endpoint |
| 0116 | media: i2c: s5k4hayx: two modes, controls and streaming |
| 0117 | dt-bindings: media: mediatek,mt6768-camsv: the CSI1 input |
| 0118 | media: mediatek: mt6768-cam: receive the front camera over CSI-2 |
| 0119 | arm64: dts: mediatek: mt6768: the front camera's CSI-2 link |
| 0120 | dt-bindings: media: mediatek,mt6768-camsv: the CSI2 input |
| 0121 | media: i2c: s5kjn1: Samsung's power order, a 26 MHz clock, a diagnosis |
| 0122 | media: mediatek: mt6768-cam: the rear camera over CSI2 |
| 0123 | arm64: dts: mediatek: a13ve: the rear main camera over CSI2 |
| 0124 | media: i2c: s5kjn1: the link at 695.5 MHz, the PDAF data off |
| 0125 | media: mediatek: mt6768-cam: the CSI-2 receiver's packet filter |
| 0126 | arm64: dts: mediatek: a13ve: the rear camera's link at 695.5 MHz |
| 0127 | media: mediatek: mt6768-cam: no scratch buffer, cached buffers on request |
| 0128 | arm64: dts: mediatek: a13ve: a 384 MiB CMA area below 4 GiB |
| 0129 | arm64: dts: mediatek: a13ve: both cameras' rotation turned by 180 degrees |
| 0130 | arm64: dts: mediatek: mt6768: the second MMC host (MSDC1) |
| 0131 | arm64: dts: mediatek: a13ve: the microSD slot |
| 0132 | wifi: mt76: mt7615: mt6768: the firmware answers ARP over a sleep |
| 0133 | wifi: mt76: mt7615: mt6768: the RMAC left to the firmware's suspend mode |
| 0134 | wifi: mt76: mt7615: mt6768: the firmware's sleepy notices given back asleep |
| 0135 | arm64: dts: mediatek: a13ve: the motion sensors' supply on GPIO178 |
| 0136 | iio: accel: st_accel: no multi-read bit for the LIS2DS12 |
| 0137 | iio: magnetometer: ak8975: no fuse ROM on the AK09918 |
| 0138 | iio: accel: st_accel: no axis-enable write for the LIS2DS12 |
| 0139 | spi: spi-gpio: set SCK to its idle level at setup |
| 0140 | arm64: dts: mediatek: a13ve: the accelerometer's mount matrix |
| 0141 | arm64: dts: mediatek: a13ve: the accelerometer's z for face-up |
| 0142 | dt-bindings: soc: mediatek: mt6768-connsys: the GNSS receiver |
| 0143 | soc: mediatek: mtk-connsys: the GPS function's STP channel |
| 0144 | soc: mediatek: add mtk-connsys-gps, the GNSS receiver's stream |
| 0145 | arm64: dts: mediatek: mt6768: the GNSS receiver of CONNSYS; its LNA on the A13 |
| 0146 | soc: mediatek: mtk-connsys-gps: the co-clock, efuse and LNA pin ioctls |
| 0147 | soc: mediatek: system sleep of the MT6768 through the SPM |
| 0148 | arm64: dts: mediatek: mt6768: the SPM's system sleep |
| 0149 | soc: mediatek: mt6768-spm-sleep: the SPM firmware image of this DRAM |
| 0150 | arm64: dts: mediatek: a13ve: the SPM firmware images and LK's DRAM type |
| 0151 | soc: mediatek: ccci: the SPM firmware started with this DRAM's image |
| 0152 | iio: common: st_sensors: keep sampling while event functions are on |
| 0153 | iio: accel: st_accel: the LIS2DS12's wake-up and tilt events |
| 0154 | dt-bindings: iio: st-sensors: allow wakeup-source |
| 0155 | arm64: dts: mediatek: a13ve: the accelerometer's INT1 on GPIO2, a wakeup |
| 0156 | arm64: dts: mediatek: a13ve: the accelerometer's events by level |
| 0157 | iio: accel: st_accel: at most four events a second while it moves |
| 0158 | dt-bindings: media: i2c: add the Fitipower FP5529 voice coil driver |
| 0159 | media: i2c: add a Fitipower FP5529 lens voice coil driver |
| 0160 | arm64: dts: mediatek: a13ve: the rear camera's focus motor |
| 0161 | media: i2c: s5kjn1: allow a shorter frame than the mode's default |
| 0162 | mmc: mtk-sd: step an eMMC down when its fast timing fails |
| 0163 | arm64: dts: mediatek: a13ve: the eMMC in HS400 |
| 0164 | wifi: mt76: mt7615: name the frame that woke the system |
| 0165 | rtc: mt6397: turn the alarm off when the core asks |
| 0166 | dt-bindings: mfd: mediatek,mt6397: the RTC's year base and power-on alarm |
| 0167 | rtc: mt6397: an alarm set at power-off powers the phone on |
| 0168 | arm64: dts: mediatek: a13ve: the RTC's power-on alarm |
| 0169 | phy: mediatek: tphy: force the session valid in host mode too |
| 0170 | usb: musb: mediatek: a default role for the role switch |
| 0171 | power: supply: sm5714_charger: VBUS out for USB OTG |
| 0172 | dt-bindings: usb: add the Silicon Mitus SM5714 Type-C port |
| 0173 | usb: typec: add the SM5714's Type-C port (CC only) |
| 0174 | arm64: dts: mediatek: a13ve: USB OTG |
| 0175 | arm64: dts: mediatek: mt6768, a13ve: say where the hardware data come from |
| 0178 | dt-bindings: display: panel: the Novatek NT36672C panel of the Galaxy A13 |
| 0179 | dt-bindings: input: touchscreen: add the Novatek NT36672C |
| 0180 | Input: add the Novatek NT36672C touchscreen |
| 0181 | drm/panel: add the Novatek NT36672C panel of the Galaxy A13 |
| 0182 | arm64: dts: mediatek: the Samsung Galaxy A13 with the CSOT panel |
| 0183 | wifi: mt76: mt7615: mt6768: let broadcast frames in |

## Notes

- **Memory.** The DTB's memory is the System RAM of Samsung's kernel on
  this phone. The regions the bootloader and the secure world keep inside
  it are `no-map` here (the modem's, the TEE's, LK's, ATF's, the SSPM's).
  The pools Samsung's kernel made for itself at boot (SSMR, the
  zone-movable pool, the default CMA area) are plain memory here: about
  3.4 of 4 GB.
- **Watchdog.** LK leaves MediaTek's TOPRGU watchdog running; without its
  driver the phone resets some 30 s into the kernel (a black, lit screen).
- **Interrupts.** The SoC's interrupt lines are active low; the sysirq
  block inverts them for the GIC (`mediatek,mt6577-sysirq`).
- **Clocks.** `drivers/clk/mediatek/clk-mt6768-*.c`: apmixedsys,
  topckgen, infracfg_ao, pericfg. `tools/gen-clk-mt6768.py` makes their
  tables from Samsung's driver. MediaTek's clock helpers read registers
  through syscon regmaps: `MFD_SYSCON` is a must.
- **eMMC.** The MSDC is the MT8183's (a separate top block). HS400 at
  1.8 V (0163): the pins with Samsung's settings, HS200 tuned at 192 MHz
  from the MSDCPLL LK sets up, then HS400 with Samsung's data strobe
  delay; a failed or narrow tuning or a run of bus errors steps the card
  down to HS200, then High Speed (0162; `mtk_sd.max_timing=hs` or `=hs200`
  limits it from the start). Measured: about 284 MB/s read and 194 MB/s
  write (High Speed: 44 and 41).
- **Screen.** LK leaves the panel lit and its display engine scanning out
  a framebuffer at 0x78ac0000 (stride 4352, read as XRGB8888: `a8r8g8b8`
  in the DT; `a8b8g8r8` swaps red and blue); simpledrm shows it until
  mediatek-drm takes the display over (see Display below; to boot with
  simpledrm only: `initcall_blacklist=mtk_drm_init`).
- **ext4.** The root is shared with Samsung's kernel. A filesystem with
  `orphan_file` that 7.3 did not unmount (a reset) is left with
  `orphan_present`, which 4.19 does not know: it mounts the root read-only
  only, and its boot falls to the rescue. `image/build-rootfs.sh` makes the
  root without `orphan_file`; an older root needs
  `e2fsck -f` and `tune2fs -O ^orphan_file`.
- **Runtime PM.** `spi-mt65xx` gates its clock after probe and ungates it
  only through runtime PM: without `CONFIG_PM` every transfer times out,
  without a single interrupt.
- **Touch.** `drivers/input/touchscreen/himax_hx83112f.c`: the HX83112F
  has no flash; at every power-on the driver stops its MCU, writes the
  firmware's code to its instruction RAM and its configuration to its data
  RAM, checks both with the chip's CRC engine, and starts it. Reports are
  80 bytes: ten points, their sizes, the point count at byte 52 (its high
  nibble is the raw data that follows, 0 or 0xf when none) and a sum of
  zero. The firmware file is Samsung's, built into their kernel: it is
  never shipped, and `tools/a13-touch-fw` takes it from the phone's own
  stock boot image into the root image at install time (image/README.md).
  The A13 has no proximity sensor: the firmware's ear detection (off
  until `in_proximity_ear_detect` of the IIO device "hx83112f" is 1 or 3)
  stands in for one, as under Android, while the panel is on. A call's screen-off must therefore blank by
  the backlight only: with the panel powered down the firmware is gone
  and no "far" comes.
- **Touch on the CSOT panel.** `drivers/input/touchscreen/novatek_nt36672c.c`:
  the NT36672C has no flash either; its boot loader takes the firmware's
  partitions into the SRAM and checks code and data (CRC-32, most
  significant bit first) before it starts them. Reports are read from
  offset 0 of the event buffer's page: ten points of six bytes, a sum of
  zero over 65 bytes. Not done: ear detection, gestures. Written from
  Samsung's driver; works on one phone (firmware version 0x04).
- **Tests** of the CSOT parts, of Wi-Fi and of the system image, on a PC
  and on the phone, and what they gave: [tests/README.md](tests/README.md).
- **Pins.** `drivers/pinctrl/mediatek/pinctrl-mt6768.c` on MediaTek's
  "paris" code; `tools/gen-pinctrl-mt6768.py` makes its pin table and
  `mt6768-pinfunc.h` from Samsung's pin data.
- **The PMIC wrapper.** Its registers are laid out as the MT6779's (read
  on the phone; the register header of Samsung's HAL for the MT6768 is
  0xc off in that part). LK sets it up and the driver leaves it so. The
  PMIC's interrupt is not a wire: the wrapper's status update reads the
  PMIC's interrupt status and latches it in `EINT_STA`, which raises the
  virtual EINT 144 until cleared in `EINT_CLR`; the MT6358's handler
  clears it (`mtk_pwrap_eint_ack()`), or the line fires 8000 times a
  second.
- **The wrapper's exceptions.** LK enables both of the wrapper's
  exception sets (INT_EN, INT1_EN 0x17ff); the handler logs and clears
  both. Do not read the whole PMIC map through regmap's debugfs
  (`1000d000.pwrap/registers`): it latches INT1 bit 12, which without
  0087 held the interrupt up some 700,000 times a second. Read single
  registers (`dd bs=11 skip=$((reg/2)) count=1` on that file).
- **Keys and the hardware reset.** Power and Volume Down are the PMIC's
  power and home keys, Volume Up the SoC keypad's row 0, column 1. The
  MT6358 keeps its long-press reset bits where the MT6331 does; with the
  MT6397's, mainline's driver turned the reset by the keys off. The DT
  asks for Samsung's setting: two keys, the shortest time.
- **RTC.** LK and Samsung's kernel count the years from 1968
  (`mediatek,year-base = <1968>`); mainline counted from 1900 and read
  2086.
- **Powering off** clears the MT6358's power hold bit; PSCI's
  SYSTEM_OFF never returns here.
- **/dev/mem** stays, to read registers by hand, but filtered
  (`STRICT_DEVMEM`, `IO_STRICT_DEVMEM`): no RAM and no I/O memory a driver
  holds (`/proc/iomem`). A register of a bound driver is read with a
  kernel built without `IO_STRICT_DEVMEM`, or the driver unbound first.
- **USB.** MediaTek's MUSB and T-PHY. VBUS is sensed by the charger, not
  the PHY: `mediatek,force-vbus` (our T-PHY change) forces the session
  valid in device mode, as the vendor kernel does, or the PC never sees
  the phone. The ACM console (ttyGS0) drops what is written to it while
  no program on the PC has the port open (no DTR), so a shell on it no
  longer holds up a shutdown for 25 s; open the PC's ttyACM0 and press
  Enter for a prompt. LK's boot mode and times are in the kernel log
  (`lk-devinfo ... LK: mode=... lk_t=...`).
- **Power domains.** `mt6768-pm-domains.h`: the SPM is laid out as the
  MT8183's; described are the GPU's (MFG_ASYNC, MFG, its two cores),
  CONN and DIS (always on: LK scans out from it). The modem's MD1 is
  switched by the CCCI driver itself, with its own sequence.
- **Display.** mediatek-drm takes over the path LK runs (OVL0, RDMA0,
  DSI0; the colour engines not yet) and the BOE panel on the HX83112F
  (`panel-himax-hx83112f.c`, 1080x2408 at 60 Hz, four lanes at
  1125 Mbit/s as LK runs them). Taking over a running display needed:
  the DSI's video stopped at the end of a frame before the panel's
  commands, the shadow registers as LK sets them, the mutex emptied of
  LK's modules and started only once the output is on, the OVL's frame
  done interrupt masked until vblank is on (LK leaves it enabled; an
  early one oopsed at boot now and then), DIS kept on through deferred
  probes. A DSI command that times out stops the output instead of
  hanging the kernel. There is no SMI larb or M4U driver yet: the
  engines read physical addresses below 4 GiB, from CMA, and the driver
  refuses to start if LK left a display port translated by the M4U.
  The touchscreen follows the panel and reloads its firmware after each
  panel power-on. The backlight is the KTZ8864's LED current (an
  LM36274 to the TI LMU drivers), starting from LK's brightness.
- **GPU.** Panfrost as the MT8186's, its clock from MFGCFG inside the
  MFG domain (so the clocks are unprepared in runtime suspend too), VGPU
  and VSRAM_GPU coupled 0.1 V apart, MFGPLL's rate changed with mfg_sel
  parked on 26 MHz.
- **Sound.** The MT8183's AFE driver with the MT6768's differences (one
  audio PLL for both rate families, no TDM, no audio power domain or
  reset, the infra 26 MHz clock kept on), the MT6358 codec (earpiece,
  headset, microphones), our AW88230 driver for the loudspeaker on I2S1
  and the sound card `mt6768-mt6358.c`; calls through the hostless
  speech path between the modem's PCM 2 and the codec or I2S1. Fixed on
  the way: the PCM interfaces' 2-bit rate fields (calls sounded chopped),
  the clock gates written while the regmap was cache only (no sound after
  the first runtime suspend), the MT6358's handset gain and its ADCs' RC
  tuning. debugfs `hw_regs` and `pcm2_fifo` of the AFE are debugging aids.
- **Battery.** Our SM5714 drivers: the fuel gauge reads the model LK set
  up; the charger switches charging itself (LK leaves it off after a cold
  boot), with temperature bands, a voltage guard, a safety timer, the
  charge limit from userspace and the cable's BC1.2 type.
- **Charging while off.** With the phone off, a charger makes the PMIC
  start it and LK takes its power-off charging path: it boots this image
  with a charger boot mode (8 in LK's source, 10 on this phone with a PC's
  cable; `androidboot.mode=charger` either way) in its own DTB, which only
  lk-devinfo's log line shows (`LK: mode=10 ...`). boot/initramfs then
  runs the charging screen (`tools/a13-charger.c`, static, DRM dumb
  buffers, text in Adwaita Sans rasterised at build time by
  `tools/a13-charger-font.c`) before the eMMC, the USB gadget and the root:
  the power key held 1 s goes on with the normal boot, the charger
  unplugged for 1.5 s powers the phone off. `a13.charger=1` (or `=0`) on
  the command line forces it on (or off). Charging stays the driver's.
  Its liquid stays level with the ground: a thread reads the LIS2DS12's
  one-shot sysfs axes (`sampling_frequency` 200 first, as the udev rule
  does in Ubuntu; ~40 ms a read) through the kernel's mount matrix, about
  12 times a second with the screen on and once in ~0.5 s with it off,
  when a lift shows the screen. No sensor within 3 s: a level liquid.
  The charge limit set in Ubuntu ("Preserve Battery Health", up to 80 %,
  again below 75 %) holds here too: Ubuntu keeps it in
  `/var/lib/a13-charger/limit` (`a13-charger-limit.path` follows UPower's
  `/var/lib/upower/charging-threshold-status`), and the init reads it in
  the background while the screen starts (userdata set read-only with
  BLKROSET, as ext4 cleans orphans even on a read-only mount; mounted
  `ro,noload`, unmounted at once) and writes the battery's thresholds; the
  screen shows the target («Заряжается до 80 %», «Заряжено до 80 %»). The
  power key's boot puts them back to 0-100 % and waits for the read to end
  first; UPower sets them again. A missing or garbled record, or no root
  within 3 s: charging to 100 %, as before.
- **Power-on alarm.** An alarm of Clocks rings with the phone off, as on
  Android: at power-off `a13-poweroff-alarm` (systemd-shutdown's hook) sets
  the RTC 3 min before the next one, and rtc-mt6397 with
  `mediatek,power-on-alarm` makes that alarm the power-on time which the
  preloader checks when the RTC starts the phone (PDN1's PWRON_TIME, the
  time in SPAR0, SPAR1 and PDN2; then a normal boot with the logo). The
  kernel logs `powered on by the alarm` and the power-on time still set.
  Powered on so with a charger in, the init skips the charging screen
  (that line, or LK's `androidboot.bootreason=rtc`); in the charging
  screen (off with a charger in), the init ends it at the power-on time
  and Ubuntu boots.
- **Thermal.** The thermal controller (eight sensors on three
  controllers, calibrated from LK's efuse copy), the AP's NTC and the
  battery's sensor in zones run by the power allocator over the CPU
  clusters and the GPU (energy models from estimated coefficients). The
  PMIC (its ADC's CHIP_TEMP, through mainline's mt6359-auxadc) and the
  modem's PA thermistor (the AP AUXADC's channel 0) only power off when
  critical. generic-adc-thermal interpolates in an int (a step's
  temperature span times its value span), so the PMIC's linear table has
  points 10 C apart: one step from -40 to 150 C overflowed.
- **CPU frequency and idle.** mediatek-cpufreq on both clusters
  (MediaTek's tables of the MT6769T bin, the voltages without EEM),
  parked on MAINPLL while their PLLs relock; the CCI stays at LK's
  821 MHz. The cores' PSCI power-down state, the system timer as the
  broadcast timer.
- **Sleep.** Suspend to idle (`mem_sleep_default=s2idle`; ATF's
  SYSTEM_SUSPEND is untried). The TOPRGU watchdog LK leaves running is
  stopped over a sleep; MUSB's interrupt is disarmed for it; the power key
  wakes on its press.
- **CONNSYS, Wi-Fi, Bluetooth.** `mtk-connsys.c` powers the block and
  its MT6631, places the ROM patches in its DRAM region and patches and
  configures its MCU over BTIF (STP, WMT). Wi-Fi is mt76's MT7663 driver
  with the MT6768 glue and the firmware's legacy command set; its MAC
  sends a frame at one rate, fixed in the TXD, for all its tries, so a
  frame that failed goes once more at the most reliable rate. Group frames
  come as 802.11, not 802.3: mac80211 drops the latter, as they have no
  station (0183). Channels are 20 MHz wide only: with 40 and 80 MHz the
  firmware stops sending for good after bursts of frames
  (`a13-wifi-mainline.service.d/20-a13-20mhz.conf`). Bluetooth is
  `btmtkconnsys.c`. Firmware, calibration and the BT NVRAM come from the
  phone at run time (Samsung's vendor partition, `firmware_class.path`),
  never from this repository. For now the Wi-Fi and Bluetooth devices are
  made, and the Wi-Fi calibration written, through CONNSYS's debugfs
  (a13-wifi-mainline); the Wi-Fi driver keeps many `mt6768_*` module
  parameters from its bring-up.
- **Modem.** `drivers/soc/mediatek/ccci`: LK loads and checks the
  modem's image; the driver starts MD1 when a13-mdinit asks, with the
  register values Samsung's kernel wrote, and keeps the character devices
  Samsung's kernel had (ccci_fs, ttyC0, umts_ipc0/1, ccci_aud, ...). The
  CLDMA's receive queue runs (the modem holds its downlink otherwise),
  but its packets are dropped: no network device yet.
- **Vibrator.** A coin DC motor on the MT6358's VIBR LDO (LK leaves it
  off at 2.8 V, Samsung's kernel runs it at 3.0 V): `regulator-haptic`,
  an input device with FF_RUMBLE, the LDO's voltage following the
  effect's magnitude from 2.0 V up to 3.0 V. The LDO has 2.00-2.10 V,
  2.80-2.90 V (10 mV steps) and 3.00 V there: magnitudes up to 10% give
  2.01-2.10 V, up to 80% 2.80 V, then 2.81-2.90 V and 3.00 V.
- **Torch.** The rear camera's flash LED on the SM5714, an LED class
  device of the charger's driver (`white:flash`, brightness 1-8 for 50 to
  225 mA, the current set over I2C). It is switched by its enable pin
  (GPIO 110, mode 3), as Samsung's kernel does; the flash's pin (GPIO 159)
  is held low. Over I2C (mode 1, Samsung's fallback, the
  `sm5714_charger.torch_by_i2c` parameter) the chip read the mode back as
  off within a quarter second while charging, with no bus error and no
  light. The driver reads the mode back after switching it on and before
  switching it off, and logs the chip's status and LED fault flags when it
  was not kept. With the cable in, mode 3 was at times not taken (still
  off 5 ms later, no flags, the same request again fine), likely right
  after a new torch current: the driver waits 2 ms after a new current
  and tries the mode up to three times (debugfs `state` counts the
  retries), logging only the last miss. With VBUS it runs from VBUS;
  without, the charger is in its flash boost (5.1 V) while the torch is
  on, as Samsung's kernel does it. Off at shutdown. No flash (strobe) yet.
- **Accelerometer and magnetometer.** Both on the SCP's lines (Samsung's
  sensor hub firmware reads them). Their supply is switched by GPIO178,
  which that firmware raises and nothing on mainline did: without it the
  LIS2DLC12 answered WhoAmI 0x00 and the AK09918C WIA 00 00. Now a fixed
  regulator on GPIO178, always on, powers both (0135). The LIS2DLC12 (the
  LIS2DS12's registers) is on bit-banged SPI (GPIO13-16), the AK09918C on
  I2C7 (0x0c); both through the IIO drivers, with the mount matrix
  measured on the phone (0140, 0141). The accelerometer's INT1 reaches
  GPIO2 (EINT 2): its wake-up and tilt events, by level, wake the system
  for lift to wake (0152-0157). (st_accel_spi's "no spi_device_id for
  st,lis2dh12-accel" and the like at boot are the driver's own table,
  not this board.)
- **Cameras.** The CAM power domain (0097, 0108: a bus protection step
  that is never acknowledged is released again, else the domain stays
  on with its bus closed), the camsys gates, the S2MPB03 camera power
  chip on I2C, both sensors with Samsung's power order and a 26 MHz MCLK
  from clk26m (the rear S5KJN1's I2C bit-banged on GPIO). No ISP: SENINF
  takes the CSI-2 lanes (CSI1 for the front, CSI2 for the rear, the
  rear's PDAF packets on VC1 filtered out) and a CAMSV DMA writes the
  raw Bayer frames to memory; libcamera's simple pipeline and software
  ISP make the picture (pkg/libcamera). Buffers come from CMA (384 MiB
  below 4 GiB: the DMA takes 32-bit addresses and has no IOMMU here) and
  may be cached (V4L2_MEMORY_FLAG_NON_COHERENT): the CPU reads them for
  the soft ISP. The rear sensor sits at 270 degrees, the front at 90.
  The rear lens's voice coil driver, a Fitipower FP5529 at I2C address
  0x0c, is a V4L2 lens sub-device (0158-0160); libcamera's contrast
  autofocus moves it (pkg/libcamera).
- **microSD.** MSDC1 at 4 bits and up to 50 MHz, card detect on GPIO9,
  VMCH and VMC as the card's supplies (off without a card). The DT
  aliases keep the eMMC at mmc0/mmcblk0 whichever host probes first: the
  root and the tools name `/dev/mmcblk0pNN`. FAT, exFAT and the code
  pages are in the config.
- **Bindings.** Not every compatible has its binding document yet: the
  board, the MT6768's clock controllers (mcusys and mfgcfg included), its
  pin controller and PMIC wrapper, the HX83112F's touchscreen, the
  SM5714's charger and fuel gauge.

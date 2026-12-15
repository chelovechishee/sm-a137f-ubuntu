// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * a13-wmt: brings up MediaTek's CONNSYS (Wi-Fi, Bluetooth, GPS, FM in the
 * MT6768) for the wmt_drv module, in place of Android's closed wmt_loader
 * and wmt_launcher. Written from the driver's sources (src/modules/
 * connectivity/common: wmt_detect.c, wmt_dev.c, wmt_ctrl.c, wmt_ic_soc.c).
 *
 * The loader half, on /dev/wmtdetect: initialize the CONNSYS hardware,
 * read the SoC's chip id, tell it to the driver, read the A-die id, and
 * let the driver create its devices (DO_MODULE_INIT).
 *
 * The launcher half, on /dev/stpwmt: name the config file (WMT_SOC.cfg),
 * set the STP interface (BTIF, FM over the common interface), then serve
 * the driver's requests for as long as it runs. The driver puts a request
 * as a string and wakes poll(); we read it, answer through ioctls and
 * write "ok":
 *   srh_patch       the patch files (*_patch_*_hdr.bin): their number, then
 *                   for each its download sequence, name and address
 *   srh_rom_patch   the ROM patches (*_ram_*_hdr.bin): for each its type
 *                   (BT, Wi-Fi, WMT), name and EMI address
 *   update_patch_version   nothing to do here
 * The patch headers are MediaTek's: 16 bytes of build time, "ALPS", hw and
 * sw version, then at 0x18 the patch info whose last three bytes are the
 * address (the first byte of the address is 0) and, for ROM patches, the
 * type in the byte at 0x1f.
 *
 * The files are read by the driver itself with request_firmware(), by name.
 *
 * Under systemd (Type=notify) it reports READY=1 once the driver may power
 * the chip on, so the Wi-Fi modules can follow it.
 *
 *   a13-wmt [-d FIRMWARE_DIR] [-o]      (/vendor/firmware; -o: power on at once)
 */
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <fnmatch.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/ioctl.h>
#include <unistd.h>

/* wmt_detect.h */
#define WMT_DETECT_IOC_MAGIC 'w'
#define COMBO_IOCTL_SET_CHIP_ID _IOW(WMT_DETECT_IOC_MAGIC, 1, int)
#define COMBO_IOCTL_GET_SOC_CHIP_ID _IOR(WMT_DETECT_IOC_MAGIC, 3, int)
#define COMBO_IOCTL_DO_MODULE_INIT _IOR(WMT_DETECT_IOC_MAGIC, 4, int)
#define COMBO_IOCTL_GET_ADIE_CHIP_ID _IOR(WMT_DETECT_IOC_MAGIC, 9, int)
#define COMBO_IOCTL_CONNSYS_SOC_HW_INIT _IOR(WMT_DETECT_IOC_MAGIC, 10, int)

/* wmt_dev.c */
#define WMT_IOC_MAGIC 0xa0
#define WMT_IOCTL_SET_STP_MODE _IOW(WMT_IOC_MAGIC, 5, int)
#define WMT_IOCTL_LPBK_POWER_CTRL _IOW(WMT_IOC_MAGIC, 7, int)
#define WMT_IOCTL_SET_LAUNCHER_KILL _IOW(WMT_IOC_MAGIC, 13, int)
#define WMT_IOCTL_SET_PATCH_NUM _IOW(WMT_IOC_MAGIC, 14, int)
#define WMT_IOCTL_SET_PATCH_INFO _IOW(WMT_IOC_MAGIC, 15, char *)
#define WMT_IOCTL_WMT_CFG_NAME _IOWR(WMT_IOC_MAGIC, 21, char *)
#define WMT_IOCTL_WMT_QUERY_CHIPID _IOR(WMT_IOC_MAGIC, 22, int)
#define WMT_IOCTL_WMT_TELL_CHIPID _IOW(WMT_IOC_MAGIC, 23, int)
#define WMT_IOCTL_SET_ROM_PATCH_INFO _IOW(WMT_IOC_MAGIC, 31, char *)

#define STP_BTIF_FULL 0x03
#define WMT_FM_COMM 0x02
#define WMTDRV_TYPE_ANT 5
#define NAME_MAX_WMT 256

/* wmt_lib.h */
struct wmt_patch_info {
	uint32_t dowloadSeq;
	uint8_t addRess[4];
	uint8_t patchName[256];
};
struct wmt_rom_patch_info {
	uint32_t type;
	uint8_t addRess[4];
	uint8_t patchName[256];
};

static const char *fwdir = "/vendor/firmware";
static int wmt = -1;

static void say(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void say(const char *fmt, ...)
{
	va_list ap;
	va_start(ap, fmt);
	fputs("a13-wmt: ", stderr);
	vfprintf(stderr, fmt, ap);
	fputc('\n', stderr);
	va_end(ap);
}

static int open_retry(const char *dev, int secs)
{
	for (int i = 0; i < secs * 10; i++) {
		int fd = open(dev, O_RDWR | O_NOCTTY);
		if (fd >= 0)
			return fd;
		usleep(100000);
	}
	say("%s: %s", dev, strerror(errno));
	return -1;
}

/* the 32-byte header: 0x18..0x1f patch info */
static int header(const char *name, uint8_t h[32])
{
	char path[512];
	snprintf(path, sizeof path, "%s/%s", fwdir, name);
	int fd = open(path, O_RDONLY);
	if (fd < 0 || read(fd, h, 32) != 32 || memcmp(h + 16, "ALPS", 4)) {
		say("%s: not a MediaTek patch", path);
		if (fd >= 0)
			close(fd);
		return -1;
	}
	close(fd);
	return 0;
}

/* names in fwdir matching pat, sorted */
static int list(const char *pat, char names[][256], int max)
{
	struct dirent **e;
	int n = scandir(fwdir, &e, NULL, alphasort), k = 0;
	for (int i = 0; i < n; i++) {
		if (k < max && !fnmatch(pat, e[i]->d_name, 0))
			snprintf(names[k++], 256, "%s", e[i]->d_name);
		free(e[i]);
	}
	if (n >= 0)
		free(e);
	return k;
}

static int srh_patch(void)
{
	char names[8][256];
	int n = list("*_patch_*_hdr.bin", names, 8);
	if (!n) {
		say("srh_patch: no *_patch_*_hdr.bin in %s", fwdir);
		return -1;
	}
	if (ioctl(wmt, WMT_IOCTL_SET_PATCH_NUM, n) < 0)
		say("SET_PATCH_NUM %d: %s (set before?)", n, strerror(errno));
	for (int i = 0; i < n; i++) {
		struct wmt_patch_info p = { .dowloadSeq = i + 1 };
		uint8_t h[32];
		if (header(names[i], h))
			return -1;
		p.addRess[0] = 0;
		memcpy(p.addRess + 1, h + 0x19, 3);
		snprintf((char *)p.patchName, sizeof p.patchName, "%s", names[i]);
		if (ioctl(wmt, WMT_IOCTL_SET_PATCH_INFO, &p) < 0) {
			say("SET_PATCH_INFO %s: %s", names[i], strerror(errno));
			return -1;
		}
		say("patch %d: %s, address %02x %02x %02x %02x", i + 1, names[i],
		    p.addRess[0], p.addRess[1], p.addRess[2], p.addRess[3]);
	}
	return 0;
}

static int srh_rom_patch(void)
{
	char names[8][256];
	int n = list("*_ram_*_hdr.bin", names, 8);
	for (int i = 0; i < n; i++) {
		struct wmt_rom_patch_info p = { 0 };
		uint8_t h[32];
		if (header(names[i], h))
			continue;
		p.type = h[0x1f];
		if (p.type >= WMTDRV_TYPE_ANT) {
			say("%s: type %u?", names[i], p.type);
			continue;
		}
		memcpy(p.addRess + 1, h + 0x19, 3);
		snprintf((char *)p.patchName, sizeof p.patchName, "%s", names[i]);
		if (ioctl(wmt, WMT_IOCTL_SET_ROM_PATCH_INFO, &p) < 0) {
			say("SET_ROM_PATCH_INFO %s: %s", names[i], strerror(errno));
			return -1;
		}
		say("ROM patch type %u: %s, EMI offset 0x%06x", p.type, names[i],
		    p.addRess[2] << 16 | p.addRess[1] << 8 | p.addRess[0]);
	}
	return 0;
}

static void bye(int sig)
{
	(void)sig;
	if (wmt >= 0)
		ioctl(wmt, WMT_IOCTL_SET_LAUNCHER_KILL, 1);
	_exit(0);
}

/* sd_notify(), without libsystemd */
static void notify(const char *msg)
{
	const char *path = getenv("NOTIFY_SOCKET");
	struct sockaddr_un a = { .sun_family = AF_UNIX };
	if (!path || (path[0] != '/' && path[0] != '@') || strlen(path) >= sizeof a.sun_path)
		return;
	strcpy(a.sun_path, path);
	if (path[0] == '@')
		a.sun_path[0] = 0;
	int s = socket(AF_UNIX, SOCK_DGRAM | SOCK_CLOEXEC, 0);
	if (s < 0)
		return;
	sendto(s, msg, strlen(msg), 0, (struct sockaddr *)&a,
	       offsetof(struct sockaddr_un, sun_path) + strlen(path));
	close(s);
}

int main(int argc, char **argv)
{
	int on = 0, c;
	while ((c = getopt(argc, argv, "d:o")) != -1) {
		if (c == 'd')
			fwdir = optarg;
		else if (c == 'o')
			on = 1;
		else {
			fprintf(stderr, "usage: a13-wmt [-d FIRMWARE_DIR] [-o]\n");
			return 2;
		}
	}
	setvbuf(stderr, NULL, _IOLBF, 0);

	/* the loader half */
	int det = open_retry("/dev/wmtdetect", 10);
	if (det < 0)
		return 1;
	int r = ioctl(det, COMBO_IOCTL_CONNSYS_SOC_HW_INIT, 0);
	say("CONNSYS hardware init: %d", r);
	int chip = -1;
	for (int i = 0; i < 10 && chip <= 0; i++) {
		chip = ioctl(det, COMBO_IOCTL_GET_SOC_CHIP_ID, 0);
		if (chip <= 0)
			usleep(200000);
	}
	if (chip <= 0) {
		say("no SoC chip id");
		return 1;
	}
	say("chip 0x%04x", chip);
	ioctl(det, COMBO_IOCTL_SET_CHIP_ID, chip);
	say("A-die 0x%04x", ioctl(det, COMBO_IOCTL_GET_ADIE_CHIP_ID, 0));
	r = ioctl(det, COMBO_IOCTL_DO_MODULE_INIT, chip);
	say("driver init: %d", r);
	if (r < 0)
		return 1;
	close(det);

	/* the launcher half */
	wmt = open_retry("/dev/stpwmt", 10);
	if (wmt < 0)
		return 1;
	signal(SIGTERM, bye);
	signal(SIGINT, bye);
	char cfg[NAME_MAX_WMT] = "WMT_SOC.cfg";
	if (ioctl(wmt, WMT_IOCTL_WMT_CFG_NAME, cfg) < 0)
		say("WMT_CFG_NAME: %s", strerror(errno));
	int kchip = ioctl(wmt, WMT_IOCTL_WMT_QUERY_CHIPID, 0);
	if (kchip > 0)
		ioctl(wmt, WMT_IOCTL_WMT_TELL_CHIPID, kchip);
	if (ioctl(wmt, WMT_IOCTL_SET_STP_MODE, STP_BTIF_FULL | WMT_FM_COMM << 4) < 0)
		say("SET_STP_MODE: %s", strerror(errno));
	ioctl(wmt, WMT_IOCTL_SET_LAUNCHER_KILL, 0);
	say("ready (chip 0x%04x), firmware from %s", kchip, fwdir);
	notify("READY=1");
	if (on)
		say("power on: %d", ioctl(wmt, WMT_IOCTL_LPBK_POWER_CTRL, 2));

	struct pollfd p = { wmt, POLLIN, 0 };
	for (;;) {
		if (poll(&p, 1, -1) < 0) {
			if (errno == EINTR)
				continue;
			say("poll: %s", strerror(errno));
			return 1;
		}
		if (!(p.revents & POLLIN))
			continue;
		char cmd[NAME_MAX_WMT + 1] = { 0 };
		ssize_t n = read(wmt, cmd, NAME_MAX_WMT);
		if (n <= 0)
			continue;
		cmd[n] = 0;
		int ok;
		if (!strcmp(cmd, "srh_patch"))
			ok = srh_patch() == 0;
		else if (!strcmp(cmd, "srh_rom_patch"))
			ok = srh_rom_patch() == 0;
		else if (!strcmp(cmd, "update_patch_version"))
			ok = 1;
		else {
			say("unknown request \"%s\"", cmd);
			ok = 0;
		}
		say("%s: %s", cmd, ok ? "ok" : "failed");
		const char *resp = ok ? "ok" : "fail";
		if (write(wmt, resp, strlen(resp)) < 0)
			say("write: %s", strerror(errno));
	}
}

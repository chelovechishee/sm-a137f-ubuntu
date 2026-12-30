// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * The init of the QEMU test of the CSOT panel's drivers (test-csot-qemu.sh):
 * it drives fake-a13-csot.c through debugfs and looks at what the real
 * drivers make of it, on the input device and on the fake DSI. Its lines
 * "ok ..." and "FAIL ..." and the last one, "RESULT ...", are the result.
 * "part=" on the command line is one of touch, panel, trouble and cycles:
 * they do not depend on each other and run in a QEMU each, at once.
 */
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/input.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mount.h>
#include <sys/reboot.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

#define D "/sys/kernel/debug/fake-a13/"
#define FW "/lib/firmware/tsp_novatek/nt36672_a13ve_csot.bin"

static int fails, checks, ev = -1;

static void check(int ok, const char *fmt, ...)
{
	va_list a;

	checks++;
	fails += !ok;
	printf(ok ? "ok   " : "FAIL ");
	va_start(a, fmt);
	vprintf(fmt, a);
	va_end(a);
	printf("\n");
}

static int cmd(const char *fmt, ...)
{
	char b[256];
	va_list a;
	int fd, n, ret;

	va_start(a, fmt);
	n = vsnprintf(b, sizeof(b), fmt, a);
	va_end(a);
	fd = open(D "cmd", O_WRONLY);
	if (fd < 0)
		return -errno;
	ret = write(fd, b, n) < 0 ? -errno : 0;
	close(fd);
	return ret;
}

static int state(const char *key)
{
	char b[256] = "", k[32], *p;
	int fd = open(D "state", O_RDONLY);

	if (fd < 0 || read(fd, b, sizeof(b) - 1) < 0)
		return -1;
	close(fd);
	snprintf(k, sizeof(k), "%s=", key);
	p = strstr(b, k);
	return p ? atoi(p + strlen(k)) : -1;
}

/* until the chip's firmware started for the n-th time and reports */
static int wait_starts(int n, int ms)
{
	for (; ms > 0; ms -= 20) {
		if (state("starts") >= n && state("running") == 1) {
			usleep(300000);	/* the baseline, the version */
			return 1;
		}
		usleep(20000);
	}
	return 0;
}

static unsigned char *slurp(const char *path, size_t *len)
{
	FILE *f = fopen(path, "rb");
	unsigned char *b = malloc(1 << 20);

	*len = f ? fread(b, 1, 1 << 20, f) : 0;
	if (f)
		fclose(f);
	return b;
}

static unsigned int le32(const unsigned char *p)
{
	return p[0] | p[1] << 8 | p[2] << 16 | (unsigned int)p[3] << 24;
}

/* every partition of the file is in the SRAM where the file wants it */
static void check_sram(void)
{
	size_t fl, sl;
	unsigned char *f = slurp(FW, &fl), *s = slurp(D "sram", &sl);
	unsigned int i, from, to, len, n = 0, bad = 0, data = le32(f + 12);

	for (i = 0; i < 2 + 13 + 3; i++) {
		if (i < 2) {
			from = le32(f + 12 * i);
			to = le32(f + 12 * i + 4);
			len = le32(f + 12 * i + 8);
		} else {
			unsigned char *e = i < 15 ? f + 0x30 + 16 * (i - 2) : f + data + 16 * (i - 15);

			to = le32(e);
			len = le32(e + 4);
			from = le32(e + 8);
		}
		if (!len)
			continue;
		n++;
		if (from + len + 1 > fl || to + len + 1 > sl || memcmp(f + from, s + to, len + 1)) {
			/* the running firmware owns its event buffer */
			printf("     partition %u at 0x%x differs\n", i, to);
			bad++;
		}
	}
	check(n >= 5 && !bad, "%u partitions of the firmware are in the SRAM", n);
	free(f);
	free(s);
}

struct slots { __s32 code, v[10]; };

static void slots(int code, struct slots *s)
{
	memset(s, 0, sizeof(*s));
	s->code = code;
	if (ioctl(ev, EVIOCGMTSLOTS(sizeof(*s)), s) < 0)
		perror("EVIOCGMTSLOTS");
}

static int fingers(void)
{
	struct slots s;
	int i, n = 0;

	slots(ABS_MT_TRACKING_ID, &s);
	for (i = 0; i < 10; i++)
		n += s.v[i] >= 0;
	return n;
}

/* the frames (SYN_REPORT) that came, the queue emptied */
static int frames(void)
{
	struct pollfd p = { .fd = ev, .events = POLLIN };
	struct input_event e;
	int n = 0;

	while (poll(&p, 1, 100) > 0 && read(ev, &e, sizeof(e)) == sizeof(e))
		n += e.type == EV_SYN && e.code == SYN_REPORT;
	return n;
}

struct point { int id, status, x, y, size; };

static int report(const char *kind, const struct point *p, int n)
{
	char hex[160] = "";
	int i, l = 0;

	for (i = 0; i < n; i++)
		l += snprintf(hex + l, sizeof(hex) - l, "%02x%02x%02x%02x%02x%02x",
			      p[i].id << 3 | p[i].status, p[i].x >> 4, p[i].y >> 4,
			      (p[i].x & 15) << 4 | (p[i].y & 15), p[i].size, 0x20);
	for (; i < 10; i++)
		l += snprintf(hex + l, sizeof(hex) - l, "ffffffffffff");
	i = cmd("%s %s", kind, hex);
	usleep(30000);
	return i;
}

static int at(int slot, int x, int y)
{
	struct slots id, sx, sy;

	slots(ABS_MT_TRACKING_ID, &id);
	slots(ABS_MT_POSITION_X, &sx);
	slots(ABS_MT_POSITION_Y, &sy);
	if (id.v[slot] >= 0 && sx.v[slot] == x && sy.v[slot] == y)
		return 1;
	printf("     slot %d: id %d at %d,%d, not %d,%d\n", slot, id.v[slot],
	       sx.v[slot], sy.v[slot], x, y);
	return 0;
}

static int open_input(void)
{
	char path[64], name[64];
	int i, fd;

	for (i = 0; i < 16; i++) {
		snprintf(path, sizeof(path), "/dev/input/event%d", i);
		fd = open(path, O_RDONLY | O_NONBLOCK);
		if (fd < 0)
			continue;
		if (ioctl(fd, EVIOCGNAME(sizeof(name)), name) > 0 &&
		    !strcmp(name, "Novatek NT36672C"))
			return fd;
		close(fd);
	}
	return -1;
}

static void print_file(const char *title, const char *path)
{
	char b[4096];
	int fd = open(path, O_RDONLY);
	ssize_t n;

	printf("BEGIN %s\n", title);
	fflush(stdout);
	while (fd >= 0 && (n = read(fd, b, sizeof(b))) > 0)
		if (write(1, b, n) < 0)
			break;
	printf("END %s\n", title);
	close(fd);
}

static void touch_tests(void)
{
	struct point ten[10];
	struct input_absinfo ax, ay;
	int i, n;

	ioctl(ev, EVIOCGABS(ABS_MT_POSITION_X), &ax);
	ioctl(ev, EVIOCGABS(ABS_MT_POSITION_Y), &ay);
	check(ax.maximum == 1079 && ay.maximum == 2407, "the size: %dx%d", ax.maximum + 1, ay.maximum + 1);

	frames();
	report("report", (struct point[]){ { 1, 1, 100, 200, 9 } }, 1);
	check(fingers() == 1 && at(0, 100, 200), "one finger down");
	report("report", (struct point[]){ { 1, 2, 0x437, 0x967, 9 } }, 1);
	check(at(0, 0x437, 0x967), "it moves to the last pixel");
	report("report", (struct point[]){ { 1, 2, 1080, 2408, 0 } }, 1);
	check(at(0, 1079, 2407), "one past the edge is the edge");
	report("report", (struct point[]){ { 1, 2, 1081, 5, 9 } }, 1);
	check(fingers() == 0, "outside the panel: no finger");
	report("report", (struct point[]){ { 3, 1, 5, 6, 9 }, { 1, 1, 7, 8, 9 } }, 2);
	check(fingers() == 2 && at(2, 5, 6) && at(0, 7, 8), "two fingers keep their slots in any order");
	report("report", (struct point[]){ { 1, 2, 9, 8, 9 }, { 3, 0, 5, 6, 9 } }, 2);
	check(fingers() == 1 && at(0, 9, 8), "status 0 is a finger up");
	report("report", NULL, 0);
	check(fingers() == 0, "an empty report: all up");
	for (i = 0; i < 10; i++)
		ten[i] = (struct point){ i + 1, i % 3 ? 2 : 6, 100 * i + 1, 200 * i + 3, i };
	report("report", ten, 10);
	for (i = 0, n = 0; i < 10; i++)
		n += at(i, 100 * i + 1, 200 * i + 3);
	check(fingers() == 10 && n == 10, "ten fingers, gloves too");

	frames();
	report("badsum", ten, 1);
	check(fingers() == 10 && frames() == 0, "a report with a wrong sum is dropped");
	report("report", (struct point[]){ { 30, 0, 0x20, 0, 0 } }, 1);
	check(fingers() == 10 && frames() == 0, "a gesture's or the ear's page is no touch report");
	report("report", (struct point[]){ { 11, 1, 5, 5, 5 }, { 0, 1, 5, 5, 5 } }, 2);
	check(fingers() == 0, "IDs 0 and 11 are no fingers");
}

/* the chip's own reset */
static void reset_tests(void)
{
	int i, n;

	report("report", (struct point[]){ { 1, 1, 50, 60, 9 } }, 1);
	n = state("starts");
	cmd("watchdog");
	for (i = 0; i < 9; i++) {
		cmd("irq");
		usleep(10000);
	}
	check(fingers() == 1 && state("starts") == n, "nine reports of a reset: wait");
	cmd("irq");
	check(wait_starts(n + 1, 20000), "the tenth: the firmware is loaded again");
	check(fingers() == 0, "no finger stays down over it");
	report("report", (struct point[]){ { 1, 1, 51, 61, 9 } }, 1);
	check(at(0, 51, 61), "touch works after it");
	cmd("spi_errors 1");
	report("report", (struct point[]){ { 2, 1, 7, 8, 9 } }, 1);
	report("report", (struct point[]){ { 2, 2, 8, 9, 9 } }, 1);
	check(at(1, 8, 9), "a failed read costs one report");
}

/* the panel's first prepare, once the touchscreen follows it */
static void first_prepare(void)
{
	int n;

	usleep(2500000);	/* it looks for the panel every 2 s */
	n = state("starts");
	check(cmd("panel 1") == 0, "the panel's first prepare");
	check(wait_starts(n + 1, 20000), "the panel's reset: the firmware is loaded again");
}

static void panel_tests(void)
{
	int n = state("starts"), t;

	check(cmd("panel 0") == 0, "the panel's unprepare");
	print_file("dsi off", D "dsi_log");
	check(fingers() == 0 && state("running") == 0, "the panel off: no finger, no firmware");
	t = state("reads");
	cmd("irq");
	usleep(100000);
	check(state("reads") == t, "and no reads from the chip");
	check(cmd("panel 1") == 0, "the panel's prepare");
	check(wait_starts(n + 1, 20000), "the firmware is loaded again");
	print_file("dsi on", D "dsi_log");
	report("report", (struct point[]){ { 2, 1, 500, 600, 9 } }, 1);
	check(at(1, 500, 600), "touch works after it");
}

static void trouble_tests(void)
{
	int n;

	cmd("panel 0");
	n = state("starts");
	cmd("fail_starts 2");
	cmd("panel 1");
	check(wait_starts(n + 1, 20000), "a firmware that starts at the third try");
	cmd("panel 0");
	cmd("fail_starts 3");
	cmd("panel 1");
	sleep(3);
	check(state("running") == 0, "one that does not: given up");
	report("report", (struct point[]){ { 2, 1, 5, 6, 9 } }, 1);
	check(fingers() == 0, "and no reports then");
	cmd("panel 0");
	cmd("dsi_fail_after 40");
	cmd("panel 1");
	usleep(200000);
	print_file("dsi failed", D "dsi_log");
	cmd("dsi_fail_after -1");
	cmd("panel 0");
	n = state("starts");
	cmd("panel 1");
	check(wait_starts(n + 1, 20000), "the panel's next prepare after a failed one");
}

/* many cycles, with reports all the while */
static void cycle_tests(void)
{
	pid_t pid = fork();
	int i, n;

	if (!pid) {
		for (;;) {
			report("report", (struct point[]){ { 4, 1, rand() % 1000, 9, 9 } }, 1);
			usleep(1000 + rand() % 3000);
		}
	}
	for (i = 0; i < 25; i++) {
		cmd("panel 0");
		usleep(rand() % 50000);
		cmd("panel 1");
		usleep(rand() % 900000);
	}
	n = state("starts");
	check(wait_starts(n, 20000), "25 panel cycles under reports (%d starts)", n);
	kill(pid, SIGKILL);
	waitpid(pid, NULL, 0);
}

int main(void)
{
	char line[1024] = "", *part;
	int i, fd;

	mkdir("/proc", 0755); mkdir("/sys", 0755); mkdir("/dev", 0755);
	mount("proc", "/proc", "proc", 0, "");
	mount("sysfs", "/sys", "sysfs", 0, "");
	mount("devtmpfs", "/dev", "devtmpfs", 0, "");
	mount("debugfs", "/sys/kernel/debug", "debugfs", 0, "");
	setvbuf(stdout, NULL, _IOLBF, 0);
	fd = open("/proc/cmdline", O_RDONLY);
	if (read(fd, line, sizeof(line) - 1) < 0)
		perror("cmdline");
	close(fd);
	part = strstr(line, " part=");
	part = part ? strtok(part + 6, " \n") : "";

	check(wait_starts(1, 60000), "the firmware starts at probe");
	for (i = 0; i < 100 && (ev = open_input()) < 0; i++)
		usleep(20000);
	check(ev >= 0, "the input device");
	check(state("dsi") == 1, "the panel driver attached to the DSI");
	if (ev < 0) {
		;
	} else if (!strcmp(part, "touch")) {
		check_sram();
		touch_tests();
		reset_tests();
	} else if (!strcmp(part, "panel")) {
		first_prepare();
		panel_tests();
	} else if (!strcmp(part, "trouble")) {
		first_prepare();
		trouble_tests();
	} else if (!strcmp(part, "cycles")) {
		first_prepare();
		cycle_tests();
	} else {
		check(0, "part=%s: touch, panel, trouble or cycles", part);
	}
	check(state("bad_crc") == 0, "the boot loader found no CRC wrong");
	check(state("bad_use") == 0, "the chip was used as Samsung's driver does (%d faults)", state("bad_use"));

	printf("RESULT %d checks, %d failed\n", checks, fails);
	fflush(stdout);
	sleep(1);
	reboot(RB_POWER_OFF);
	return 0;
}

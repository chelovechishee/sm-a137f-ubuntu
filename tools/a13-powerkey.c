// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * The power key as on a phone, until the desktop takes it over:
 *   screen on,  short press   → screen off, suspend
 *   screen off, short press   → screen on (the press that woke the phone
 *                               arrives after the resume and does this)
 *   screen off, woken by something else (the battery's alarm, Wi-Fi):
 *               suspend again REST_S seconds later
 * A long press is logind's (HandlePowerKeyLongPress=poweroff); logind's
 * own short press is off (HandlePowerKey=ignore), or the press that wakes
 * the phone would put it back to sleep at once.
 *
 * The screen is mtkfb's: FBIOBLANK powers the panel and its backlight off
 * and on, FBIOPAN_DISPLAY shows the framebuffer again.
 *
 * CLOCK_MONOTONIC stops in suspend, so "REST_S after the last suspend
 * request" also means "REST_S after the resume".
 *
 *   a13-powerkey [INPUT_NAME]      (mtk-kpd)
 */
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/fb.h>
#include <linux/input.h>
#include <poll.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define SHORT_MS 1500	/* a press released sooner is short */
#define REST_S 10	/* screen off and awake this long: suspend again */

static double now(void)
{
	struct timespec t;
	clock_gettime(CLOCK_MONOTONIC, &t);
	return t.tv_sec + t.tv_nsec / 1e9;
}

static int find_input(const char *want)
{
	DIR *d = opendir("/dev/input");
	struct dirent *e;
	int fd = -1;
	while (d && (e = readdir(d))) {
		char path[300], name[128] = "";
		if (strncmp(e->d_name, "event", 5))
			continue;
		snprintf(path, sizeof path, "/dev/input/%s", e->d_name);
		int f = open(path, O_RDONLY | O_CLOEXEC);
		if (f < 0)
			continue;
		if (ioctl(f, EVIOCGNAME(sizeof name - 1), name) >= 0 && !strcmp(name, want)) {
			fd = f;
			break;
		}
		close(f);
	}
	if (d)
		closedir(d);
	return fd;
}

static void screen(int on)
{
	int fb = open("/dev/fb0", O_RDWR | O_CLOEXEC);
	if (fb < 0) {
		perror("/dev/fb0");
		return;
	}
	if (ioctl(fb, FBIOBLANK, on ? FB_BLANK_UNBLANK : FB_BLANK_POWERDOWN) < 0)
		perror("FBIOBLANK");
	struct fb_var_screeninfo v;
	if (on && ioctl(fb, FBIOGET_VSCREENINFO, &v) == 0)
		ioctl(fb, FBIOPAN_DISPLAY, &v);
	close(fb);
	fprintf(stderr, "screen %s\n", on ? "on" : "off");
}

static void suspend(void)
{
	pid_t p = fork();
	if (p == 0) {
		execl("/usr/bin/systemctl", "systemctl", "suspend", (char *)NULL);
		_exit(127);
	}
	if (p > 0)
		waitpid(p, NULL, 0);
	fprintf(stderr, "suspend requested\n");
}

int main(int argc, char **argv)
{
	const char *name = argc > 1 ? argv[1] : "mtk-kpd";
	int in = -1;
	for (int i = 0; i < 50 && in < 0; i++) {
		in = find_input(name);
		if (in < 0)
			usleep(200000);
	}
	if (in < 0) {
		fprintf(stderr, "a13-powerkey: no input device \"%s\"\n", name);
		return 1;
	}
	setvbuf(stderr, NULL, _IOLBF, 0);

	int on = 1;
	double pressed = -1, asked = 0;
	struct pollfd p = { in, POLLIN, 0 };
	for (;;) {
		int timeout = -1;
		if (!on) {
			double left = asked + REST_S - now();
			timeout = left > 0 ? (int)(left * 1000) + 1 : 0;
		}
		int r = poll(&p, 1, timeout);
		if (r < 0 && errno != EINTR) {
			perror("poll");
			return 1;
		}
		if (r > 0) {
			struct input_event ev;
			if (read(in, &ev, sizeof ev) != sizeof ev)
				continue;
			if (ev.type != EV_KEY || ev.code != KEY_POWER)
				continue;
			if (ev.value == 1) {
				pressed = now();
			} else if (ev.value == 0 && pressed >= 0) {
				double held = now() - pressed;
				pressed = -1;
				if (held * 1000 >= SHORT_MS)
					continue;
				if (on) {
					on = 0;
					screen(0);
					suspend();
					asked = now();
				} else {
					on = 1;
					screen(1);
				}
			}
			continue;
		}
		/* screen off and awake for REST_S: back to sleep */
		if (!on && pressed < 0 && now() - asked >= REST_S) {
			suspend();
			asked = now();
		}
	}
}

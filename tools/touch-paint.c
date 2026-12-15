// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * Touch, seen on the screen: every finger draws dots on the framebuffer
 * (a colour per slot), and the first and last point of each stroke goes
 * to stdout with the device's raw coordinates and the pixel they map to.
 *
 *   touch-paint [SECONDS] [EVDEV] [FBDEV]     # 60 s, sec_touchscreen, /dev/fb0
 *   aarch64-linux-gnu-gcc -static -O2 -o touch-paint touch-paint.c
 */
#include <dirent.h>
#include <fcntl.h>
#include <linux/fb.h>
#include <linux/input.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <time.h>
#include <unistd.h>

#define SLOTS 10

static struct fb_var_screeninfo v;
static struct fb_fix_screeninfo f;
static uint8_t *fb;

static uint32_t px(unsigned r, unsigned g, unsigned b)
{
	return r << v.red.offset | g << v.green.offset | b << v.blue.offset |
	       (v.transp.length ? 0xffu << v.transp.offset : 0);
}

static void dot(int cx, int cy, uint32_t c)
{
	for (int y = cy - 10; y <= cy + 10; y++)
		for (int x = cx - 10; x <= cx + 10; x++)
			if (x >= 0 && y >= 0 && x < (int)v.xres && y < (int)v.yres &&
			    (x - cx) * (x - cx) + (y - cy) * (y - cy) <= 100)
				((uint32_t *)(fb + (size_t)y * f.line_length))[x] = c;
}

static int find_touch(void)
{
	char path[64], name[128];
	for (int i = 0; i < 32; i++) {
		snprintf(path, sizeof path, "/dev/input/event%d", i);
		int fd = open(path, O_RDONLY);
		if (fd < 0)
			continue;
		if (ioctl(fd, EVIOCGNAME(sizeof name), name) > 0 && !strcmp(name, "sec_touchscreen")) {
			printf("%s: %s\n", path, name);
			return fd;
		}
		close(fd);
	}
	return -1;
}

int main(int argc, char **argv)
{
	int secs = argc > 1 ? atoi(argv[1]) : 60;
	int in = argc > 2 ? open(argv[2], O_RDONLY) : find_touch();
	int fd = open(argc > 3 ? argv[3] : "/dev/fb0", O_RDWR);
	struct input_absinfo ax, ay;

	if (in < 0 || fd < 0 || ioctl(fd, FBIOGET_VSCREENINFO, &v) || ioctl(fd, FBIOGET_FSCREENINFO, &f)) {
		perror("open");
		return 1;
	}
	if (ioctl(in, EVIOCGABS(ABS_MT_POSITION_X), &ax) || ioctl(in, EVIOCGABS(ABS_MT_POSITION_Y), &ay)) {
		perror("EVIOCGABS");
		return 1;
	}
	printf("touch x %d..%d, y %d..%d; screen %ux%u\n", ax.minimum, ax.maximum,
	       ay.minimum, ay.maximum, v.xres, v.yres);
	fflush(stdout);
	fb = mmap(0, f.smem_len, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
	/* a dark background and a white line under the top 100 px */
	for (unsigned y = 0; y < v.yres; y++)
		for (unsigned x = 0; x < v.xres; x++)
			((uint32_t *)(fb + (size_t)y * f.line_length))[x] = y == 100 ? px(255, 255, 255) : px(16, 16, 32);
	v.xoffset = v.yoffset = 0;
	ioctl(fd, FBIOPAN_DISPLAY, &v);

	uint32_t col[SLOTS] = { px(255, 64, 64), px(64, 255, 64), px(64, 128, 255), px(255, 255, 64),
				px(255, 64, 255), px(64, 255, 255), px(255, 160, 64), px(160, 64, 255),
				px(255, 255, 255), px(128, 128, 128) };
	int slot = 0, x[SLOTS] = { 0 }, y[SLOTS] = { 0 }, id[SLOTS], down[SLOTS] = { 0 }, n[SLOTS] = { 0 };
	memset(id, -1, sizeof id);
	time_t end = time(0) + secs;
	struct pollfd p = { in, POLLIN, 0 };
	while (time(0) < end) {
		if (poll(&p, 1, 200) <= 0)
			continue;
		struct input_event e[64];
		int r = read(in, e, sizeof e);
		int dirty = 0;
		for (int i = 0; i < r / (int)sizeof e[0]; i++) {
			if (e[i].type == EV_ABS) {
				if (e[i].code == ABS_MT_SLOT)
					slot = e[i].value < SLOTS ? e[i].value : SLOTS - 1;
				else if (e[i].code == ABS_MT_TRACKING_ID)
					id[slot] = e[i].value;
				else if (e[i].code == ABS_MT_POSITION_X)
					x[slot] = e[i].value;
				else if (e[i].code == ABS_MT_POSITION_Y)
					y[slot] = e[i].value;
			} else if (e[i].type == EV_SYN && e[i].code == SYN_REPORT) {
				for (int s = 0; s < SLOTS; s++) {
					int sx = (long)(x[s] - ax.minimum) * (v.xres - 1) / (ax.maximum - ax.minimum);
					int sy = (long)(y[s] - ay.minimum) * (v.yres - 1) / (ay.maximum - ay.minimum);
					if (id[s] >= 0) {
						if (!down[s])
							printf("slot %d down: raw %d,%d -> px %d,%d\n", s, x[s], y[s], sx, sy);
						down[s] = 1;
						n[s]++;
						dot(sx, sy, col[s]);
						dirty = 1;
					} else if (down[s]) {
						printf("slot %d up:   raw %d,%d -> px %d,%d (%d points)\n", s, x[s], y[s], sx, sy, n[s]);
						down[s] = 0;
						n[s] = 0;
					}
				}
				fflush(stdout);
			}
		}
		if (dirty)
			ioctl(fd, FBIOPAN_DISPLAY, &v);
	}
	return 0;
}

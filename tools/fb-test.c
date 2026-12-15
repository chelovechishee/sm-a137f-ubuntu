// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * The framebuffer as the panel shows it: prints the mode and pixel format
 * of /dev/fb0, draws colour bars (red, green, blue, white, black, then a
 * grey ramp) with a frame and a cross at the corners and centre, and pans
 * to the first buffer, which is what makes MediaTek's mtkfb send it to
 * the panel.
 *
 *   fb-test [FBDEV]
 *   aarch64-linux-gnu-gcc -static -O2 -o fb-test fb-test.c
 */
#include <fcntl.h>
#include <linux/fb.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <unistd.h>

static struct fb_var_screeninfo v;

static uint32_t px(unsigned r, unsigned g, unsigned b)
{
	return (r >> (8 - v.red.length)) << v.red.offset |
	       (g >> (8 - v.green.length)) << v.green.offset |
	       (b >> (8 - v.blue.length)) << v.blue.offset |
	       (v.transp.length ? ((0xffu >> (8 - v.transp.length)) << v.transp.offset) : 0);
}

int main(int argc, char **argv)
{
	const char *dev = argc > 1 ? argv[1] : "/dev/fb0";
	struct fb_fix_screeninfo f;
	int fd = open(dev, O_RDWR);

	if (fd < 0 || ioctl(fd, FBIOGET_VSCREENINFO, &v) || ioctl(fd, FBIOGET_FSCREENINFO, &f)) {
		perror(dev);
		return 1;
	}
	printf("%s: %ux%u visible, %ux%u virtual, %u bpp, line %u bytes, smem %u\n",
	       f.id, v.xres, v.yres, v.xres_virtual, v.yres_virtual, v.bits_per_pixel,
	       f.line_length, f.smem_len);
	printf("red %u/%u green %u/%u blue %u/%u alpha %u/%u, offset %u,%u\n",
	       v.red.offset, v.red.length, v.green.offset, v.green.length,
	       v.blue.offset, v.blue.length, v.transp.offset, v.transp.length,
	       v.xoffset, v.yoffset);
	if (v.bits_per_pixel != 32) {
		fprintf(stderr, "only 32 bpp\n");
		return 1;
	}
	uint8_t *m = mmap(0, f.smem_len, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
	if (m == MAP_FAILED) {
		perror("mmap");
		return 1;
	}
	uint32_t bars[5] = { px(255, 0, 0), px(0, 255, 0), px(0, 0, 255), px(255, 255, 255), px(0, 0, 0) };
	for (unsigned y = 0; y < v.yres; y++) {
		uint32_t *row = (uint32_t *)(m + (size_t)y * f.line_length);
		for (unsigned x = 0; x < v.xres; x++) {
			uint32_t c;
			if (y < v.yres * 5 / 8)
				c = bars[x * 5 / v.xres];
			else {
				unsigned g = x * 255 / (v.xres - 1);
				c = px(g, g, g);
			}
			/* a frame 8 px in, crosses at the corners and the centre */
			int edge = x < 8 || y < 8 || x >= v.xres - 8 || y >= v.yres - 8;
			int cx = (x == v.xres / 2 || y == v.yres / 2) &&
				 (x > v.xres / 2 - 60 && x < v.xres / 2 + 60) &&
				 (y > v.yres / 2 - 60 && y < v.yres / 2 + 60);
			if (edge || cx)
				c = px(255, 0, 255);
			row[x] = c;
		}
	}
	msync(m, f.smem_len, MS_SYNC);
	v.xoffset = 0;
	v.yoffset = 0;
	if (ioctl(fd, FBIOPAN_DISPLAY, &v))
		perror("FBIOPAN_DISPLAY");
	else
		printf("panned to 0,0\n");
	return 0;
}

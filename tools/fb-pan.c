// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * FBIOPAN_DISPLAY to the current offset: MediaTek's mtkfb sends the
 * framebuffer to the panel only then, whatever was written to it before.
 *
 *   fb-pan [FBDEV]
 *   aarch64-linux-gnu-gcc -static -O2 -s -o fb-pan fb-pan.c
 */
#include <fcntl.h>
#include <linux/fb.h>
#include <stdio.h>
#include <sys/ioctl.h>

int main(int argc, char **argv)
{
	struct fb_var_screeninfo v;
	int fd = open(argc > 1 ? argv[1] : "/dev/fb0", O_RDWR);

	if (fd < 0 || ioctl(fd, FBIOGET_VSCREENINFO, &v) || ioctl(fd, FBIOPAN_DISPLAY, &v)) {
		perror("fb-pan");
		return 1;
	}
	return 0;
}

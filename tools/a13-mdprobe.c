// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * A probe of the MT6768 modem's boot: sets the boot data, starts the modem
 * and prints, without answering, what it sends on /dev/ccci_fs (its file
 * system requests) and on /dev/ccci_md1_sta (its state), for SECONDS.
 * Nothing is written anywhere. A step towards our own md init and fsd.
 *
 * The kernel takes CCCI_IOC_DO_START_MD only from a task named
 * "ccci_mdinit" (eccci/fsm/ccci_fsm_ioctl.c), hence PR_SET_NAME.
 *
 *   a13-mdprobe [SECONDS]      (30)
 */
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/prctl.h>
#include <time.h>
#include <unistd.h>

#define CCCI_IOC_MAGIC 'C'
#define CCCI_IOC_GET_MD_STATE _IOR(CCCI_IOC_MAGIC, 1, unsigned int)
#define CCCI_IOC_DO_START_MD _IO(CCCI_IOC_MAGIC, 13)
#define CCCI_IOC_SET_BOOT_DATA _IOW(CCCI_IOC_MAGIC, 47, unsigned int[16])

static double t0;
static double now(void)
{
	struct timespec t;
	clock_gettime(CLOCK_MONOTONIC, &t);
	return t.tv_sec + t.tv_nsec / 1e9 - t0;
}

static void hexdump(const char *tag, const unsigned char *b, int n)
{
	printf("%7.3f %s %d bytes\n", now(), tag, n);
	for (int i = 0; i < n && i < 512; i += 16) {
		printf("  %04x ", i);
		for (int k = 0; k < 16; k++)
			printf(i + k < n ? " %02x" : "   ", b[i + k]);
		printf("  ");
		for (int k = 0; k < 16 && i + k < n; k++)
			putchar(b[i + k] >= 32 && b[i + k] < 127 ? b[i + k] : '.');
		putchar('\n');
	}
	fflush(stdout);
}

int main(int argc, char **argv)
{
	int secs = argc > 1 ? atoi(argv[1]) : 30;
	t0 = now();
	prctl(PR_SET_NAME, "ccci_mdinit");
	setvbuf(stdout, NULL, _IOLBF, 0);

	/* the ioctls go to any CCCI character port; ccci_md1_sta is only
	 * the state */
	int sta = open("/dev/ccci_md1_sta", O_RDWR);
	if (sta < 0)
		perror("/dev/ccci_md1_sta");
	int fs = open("/dev/ccci_fs", O_RDWR);
	if (fs < 0) {
		perror("/dev/ccci_fs");
		return 1;
	}
	unsigned int st = 0;
	int r = ioctl(fs, CCCI_IOC_GET_MD_STATE, &st);
	printf("md state %u (ioctl %d)\n", st, r);

	/* mdlog mode, sbp code, dump flag (-1: keep), sbp sub id, rat check,
	 * rat string (empty: what the image supports), wm index, log level */
	unsigned int boot[16] = { 0 };
	boot[2] = (unsigned int)-1;
	r = ioctl(fs, CCCI_IOC_SET_BOOT_DATA, boot);
	printf("set boot data: %d %s\n", r, r < 0 ? strerror(errno) : "");
	r = ioctl(fs, CCCI_IOC_DO_START_MD, 0);
	printf("start md: %d %s\n", r, r < 0 ? strerror(errno) : "");

	static unsigned char buf[65536];
	struct pollfd p[2] = { { fs, POLLIN, 0 }, { sta, sta >= 0 ? POLLIN : 0, 0 } };
	while (now() < secs) {
		if (poll(p, 2, 1000) <= 0)
			continue;
		for (int i = 0; i < 2; i++) {
			if (!(p[i].revents & POLLIN))
				continue;
			int n = read(p[i].fd, buf, sizeof buf);
			if (n > 0)
				hexdump(i ? "sta" : "fs", buf, n);
			else
				printf("%7.3f %s read %d %s\n", now(), i ? "sta" : "fs", n, strerror(errno));
		}
	}
	ioctl(fs, CCCI_IOC_GET_MD_STATE, &st);
	printf("md state at the end: %u\n", st);
	return 0;
}

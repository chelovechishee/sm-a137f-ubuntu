// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * a13-ipc: talks Samsung IPC (the "FMT" channel) to the modem of the
 * SM-A137F, for finding out what its call stack wants. The modem's Samsung
 * stack sits on /dev/umts_ipc0 and umts_ipc1 (one per SIM, CCCI channels
 * underneath) and announces IPC_PWR_PHONE_PWR_UP until a RIL answers.
 *
 * A frame, as libsamsung-ipc describes the format: u16 length (the whole
 * frame), u8 mseq, u8 aseq, u8 group, u8 index, u8 type, data. Types from
 * the AP: 1 EXEC, 2 GET, 3 SET, 4 CFRM, 5 EVENT; from the modem: 1 INDI,
 * 2 RESP, 3 NOTI.
 *
 *   a13-ipc [-d DEV] [-t SECONDS] [GG:II:TT[:HEXDATA]]...
 *     sends each frame (group, index, type, data) in turn, then prints
 *     what comes back for SECONDS
 *   a13-ipc 0a:01:02:ff          IPC_MISC_ME_VERSION, GET, options 0xff
 *   a13-ipc -f FIFO              stays: one frame per line from FIFO, all
 *                                that comes back logged (the modem's stack
 *                                takes a closed port for a RIL gone)
 */
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

static double t0;
static double now(void)
{
	struct timespec t;
	clock_gettime(CLOCK_MONOTONIC, &t);
	return t.tv_sec + t.tv_nsec / 1e9 - t0;
}

static const char *type_in(int t)
{
	return t == 1 ? "INDI" : t == 2 ? "RESP" : t == 3 ? "NOTI" : "?";
}

static void show(const uint8_t *b, int n)
{
	while (n >= 7) {
		int len = b[0] | b[1] << 8;
		if (len < 7 || len > n)
			len = n;
		printf("%7.3f < len %d mseq %02x aseq %02x cmd %02x%02x %s", now(), len, b[2], b[3],
		       b[4], b[5], type_in(b[6]));
		for (int i = 7; i < len; i++)
			printf(" %02x", b[i]);
		printf("  |");
		for (int i = 7; i < len; i++)
			putchar(b[i] >= 32 && b[i] < 127 ? b[i] : '.');
		printf("|\n");
		b += len;
		n -= len;
	}
}

static uint8_t mseq = 1;

/* "GG:II:TT[:HEX]" → a frame, sent */
static int send_frame(int fd, const char *spec)
{
	uint8_t f[512];
	unsigned g, x, t;
	int n = 7, used = 0;
	if (sscanf(spec, "%x:%x:%x%n", &g, &x, &t, &used) != 3) {
		fprintf(stderr, "a13-ipc: GG:II:TT[:HEX], not %s\n", spec);
		return -1;
	}
	f[2] = mseq++;
	f[3] = 0xff;
	f[4] = (uint8_t)g;
	f[5] = (uint8_t)x;
	f[6] = (uint8_t)t;
	const char *h = spec + used;
	if (*h == ':')
		h++;
	for (; h[0] && h[1] && n < (int)sizeof f; h += 2) {
		char d[3] = { h[0], h[1], 0 };
		f[n++] = (uint8_t)strtol(d, NULL, 16);
	}
	f[0] = n & 0xff;
	f[1] = n >> 8;
	printf("%7.3f > len %d mseq %02x cmd %02x%02x type %d", now(), n, f[2], f[4], f[5], f[6]);
	for (int k = 7; k < n; k++)
		printf(" %02x", f[k]);
	printf("\n");
	if (write(fd, f, n) != n) {
		printf("write: %s\n", strerror(errno));
		return -1;
	}
	return 0;
}

int main(int argc, char **argv)
{
	const char *dev = "/dev/umts_ipc0", *fifo = NULL;
	int secs = 5, c;
	while ((c = getopt(argc, argv, "d:t:f:")) != -1) {
		if (c == 'f')
			fifo = optarg;
		else if (c == 'd')
			dev = optarg;
		else if (c == 't')
			secs = atoi(optarg);
		else
			return 2;
	}
	setvbuf(stdout, NULL, _IOLBF, 0);
	t0 = now();
	int fd = open(dev, O_RDWR | O_CLOEXEC);
	if (fd < 0) {
		perror(dev);
		return 1;
	}
	for (int i = optind; i < argc; i++) {
		if (send_frame(fd, argv[i]) < 0)
			return 2;
		usleep(200000);
	}
	int ff = -1;
	if (fifo) {
		mkfifo(fifo, 0600);
		ff = open(fifo, O_RDWR | O_CLOEXEC);	/* RDWR: no EOF when writers go */
		if (ff < 0) {
			perror(fifo);
			return 1;
		}
		secs = 0x7fffffff;
	}
	struct pollfd p[2] = { { fd, POLLIN, 0 }, { ff, POLLIN, 0 } };
	uint8_t b[65536];
	char line[1024];
	size_t ll = 0;
	while (now() < secs) {
		if (poll(p, ff >= 0 ? 2 : 1, 200) <= 0)
			continue;
		if (p[0].revents & POLLIN) {
			int n = read(fd, b, sizeof b);
			if (n > 0)
				show(b, n);
			else if (n < 0 && errno != EINTR)
				break;
		}
		if (ff >= 0 && (p[1].revents & POLLIN)) {
			ssize_t k = read(ff, line + ll, sizeof line - 1 - ll);
			if (k <= 0)
				continue;
			ll += (size_t)k;
			line[ll] = 0;
			char *nl;
			while ((nl = strchr(line, '\n'))) {
				*nl = 0;
				if (line[0] && line[0] != '#')
					send_frame(fd, line);
				memmove(line, nl + 1, strlen(nl + 1) + 1);
				ll = strlen(line);
			}
			if (ll >= sizeof line - 1)
				ll = 0;
		}
	}
	return 0;
}

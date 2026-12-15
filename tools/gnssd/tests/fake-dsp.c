// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * fake-dsp: the far end of a13-gnssd's device for the PC tests. It listens
 * on a unix socket (a13-gnssd --device PATH connects; one session per
 * connection, one at a time, like /dev/stpgps) and plays the DSP's boot
 * side as SPEC 5 (v1.1) describes it: boot-info is acked by type 0x31 (the
 * echoed counter, the word 0x1647, zeros), each fragment by type 0x32 (the
 * echoed counter). A frame sent again is acked again. On the stop command
 * it sends one frame back, for the host's read-after-stop.
 *
 *   fake-dsp --socket PATH --log FILE [--region FILE] [--drop-ack N,N..]
 *            [--silent] [--junk] [--obfuscate] [--runtime-ms N]
 *            [--hangup-after-ms N] [--sessions N]
 * --region: the synthetic image region; the received code is compared.
 * --drop-ack: the first ack for these counters is not sent; the host's
 *   resend of that frame is acked.
 * --junk: junk bytes before frames, and frames split over writes.
 * --runtime-ms: after the boot, a type 0x28 frame every N ms (obfuscated
 *   with --obfuscate), with junk types around it.
 * --hangup-after-ms: N ms after the boot, close the first session (a reset).
 * The log has one line per event: open, bootinfo, frag, ack, drop, sync,
 * boot-done, stop, close, hangup.
 *
 * Clean-room: written from SPEC.md (v1.1) sections 3 and 5; no vendor bytes.
 */
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

#include "gnssd.h"

static FILE *lg;
static uint8_t *region;
static size_t region_len;
static int drop[1024], silent, junk, obf, runtime_ms, hangup_ms = -1, sessions = -1;
static uint32_t rs = 777;

static void ev(const char *fmt, ...)
{
	va_list ap;

	va_start(ap, fmt);
	vfprintf(lg, fmt, ap);
	va_end(ap);
	fputc('\n', lg);
	fflush(lg);
}

static uint32_t rnd(void) { rs ^= rs << 13; rs ^= rs >> 17; rs ^= rs << 5; return rs; }

struct conn {
	int fd;
	int slots, expect, last_counter, booted, code_ok;
	uint8_t hdr[8];
	uint8_t *code;
	size_t code_n;
	int64_t boot_done_ns, next_rt_ns;
};

static void wr(int fd, const uint8_t *p, size_t n)
{
	while (n) {
		ssize_t k = write(fd, p, n);

		if (k <= 0) {
			if (k < 0 && errno == EAGAIN)
				continue;
			return;
		}
		p += k;
		n -= (size_t)k;
	}
}

static void send_frame(struct conn *c, uint8_t type, uint8_t *data, size_t n, int obfuscate)
{
	uint8_t out[FR_MAX_WIRE];
	size_t k;

	if (obfuscate)
		dsp_obfuscate(data, n);
	/* 0x2B carries LEN top bits 5, to see the host keep them (A10) */
	k = frame_encode_hi(type, type == 0x2B ? 5 : 0, data, n, out, sizeof(out));
	if (junk) {
		uint8_t j[16];
		size_t jn = rnd() % 16, i, cut;

		for (i = 0; i < jn; i++) {
			j[i] = (uint8_t)rnd();
			if (j[i] == 0xAA)
				j[i] = 0x01;
		}
		wr(c->fd, j, jn);
		cut = 1 + rnd() % (k - 1);
		wr(c->fd, out, cut);
		usleep(500);
		wr(c->fd, out + cut, k - cut);
	} else {
		wr(c->fd, out, k);
	}
}

static void ack(struct conn *c, uint8_t type, int counter)
{
	uint8_t d[10] = { (uint8_t)counter, (uint8_t)(counter >> 8), 0x47, 0x16 };

	send_frame(c, type, d, type == 0x31 ? sizeof(d) : 2, 0);
	ev("ack %02x %d", type, counter);
}

/* 1 when the ack went out */
static int maybe_ack(struct conn *c, uint8_t type, int counter)
{
	c->last_counter = counter;
	if (silent) {
		ev("silent %d", counter);
		return 0;
	}
	if (counter < 1024 && drop[counter]) {
		drop[counter] = 0;
		ev("drop %d", counter);
		return 0;
	}
	ack(c, type, counter);
	return 1;
}

static void boot_done(struct conn *c)
{
	c->booted = 1;
	c->code_ok = region && c->code_n == region_len - 8 && !memcmp(c->code, region + 8, c->code_n);
	c->boot_done_ns = c->next_rt_ns = mono_ns();
	ev("boot-done code=%s slots=%d", c->code_ok ? "match" : "mismatch", c->slots);
}

static void on_frame(void *ctx, const struct frame *f)
{
	struct conn *c = ctx;

	if (f->type == T_BOOTINFO && f->n == BOOTINFO_LEN) {
		if (c->expect == 1 && c->last_counter == 0 && c->code) {
			ev("bootinfo again");
		} else {
			c->slots = (f->data[22] | f->data[23] << 8) + 1;
			memcpy(c->hdr, f->data + 14, 8);
			c->expect = 1;
			c->code_n = 0;
			free(c->code);
			c->code = malloc(2u * (c->hdr[0] | c->hdr[1] << 8) + 16);
			ev("bootinfo slots=%d hdr=%s chip=%02x%02x l1=%d trailer=%c%c", c->slots,
			   region && !memcmp(region, c->hdr, 8) ? "ok" : "bad", f->data[97],
			   f->data[96], f->data[102], f->data[104], f->data[105]);
		}
		maybe_ack(c, 0x31, 0);
	} else if (f->type == T_FRAGMENT && f->n >= 2) {
		int cnt = f->data[0] | f->data[1] << 8;
		size_t want = 2u * (c->hdr[0] | c->hdr[1] << 8);

		if (cnt == c->expect - 1 && cnt >= 1) {        /* the host sent it again */
			ev("frag %d again", cnt);
			if (maybe_ack(c, 0x32, cnt) && cnt == c->slots && !c->booted)
				boot_done(c);
			return;
		}
		if (cnt != c->expect) {
			ev("frag %d unexpected (want %d)", cnt, c->expect);
			return;
		}
		if (c->code && c->code_n + f->n - 2 <= want) {
			memcpy(c->code + c->code_n, f->data + 2, f->n - 2);
			c->code_n += f->n - 2;
		}
		ev("frag %d len %zu", cnt, f->n - 2);
		c->expect++;
		if (maybe_ack(c, 0x32, cnt) && cnt == c->slots)
			boot_done(c);
	} else if (f->type == T_CMD && f->n == 2) {
		int cmd = f->data[0] | f->data[1] << 8;

		if (cmd == CMD_SYNC) {
			ev("sync");
		} else if (cmd == CMD_STOP) {
			uint8_t r[4] = { 1, 2, 3, 4 };

			ev("stop");
			send_frame(c, 0x2A, r, sizeof(r), obf);   /* something to read after it */
		} else {
			ev("cmd %d", cmd);
		}
	} else {
		ev("frame type %02x n %zu", f->type, f->n);
	}
}

static void serve(int fd, int first)
{
	struct conn c;
	struct fdec dec;
	uint8_t buf[8192];

	memset(&c, 0, sizeof(c));
	c.fd = fd;
	fdec_init(&dec);
	ev("open");
	for (;;) {
		struct pollfd pf = { .fd = fd, .events = POLLIN };
		int64_t now = mono_ns();
		ssize_t k;

		if (c.booted && hangup_ms >= 0 && first &&
		    now - c.boot_done_ns >= (int64_t)hangup_ms * 1000000) {
			ev("hangup");
			break;
		}
		if (c.booted && runtime_ms > 0 && now >= c.next_rt_ns) {
			static uint32_t tick;
			uint8_t d[12] = { 0 }, x[6] = { 1, 2, 3, 4, 5, 6 };

			memcpy(d, &tick, 4);
			tick++;
			send_frame(&c, T_TICK, d, sizeof(d), obf);
			send_frame(&c, 0x2B, x, sizeof(x), obf);
			send_frame(&c, 0x70, x, 2, 0);  /* outside 0x1D-0x63: ignored */
			c.next_rt_ns = now + (int64_t)runtime_ms * 1000000;
		}
		if (poll(&pf, 1, 5) <= 0)
			continue;
		k = read(fd, buf, sizeof(buf));
		if (k <= 0)
			break;
		fdec_feed(&dec, buf, (size_t)k, on_frame, &c);
	}
	ev("close");
	free(c.code);
	close(fd);
}

int main(int argc, char **argv)
{
	const char *sock = NULL, *log = NULL, *reg = NULL;
	struct sockaddr_un a = { .sun_family = AF_UNIX };
	int i, lfd, n = 0;

	for (i = 1; i < argc; i++) {
		if (!strcmp(argv[i], "--socket") && i + 1 < argc)
			sock = argv[++i];
		else if (!strcmp(argv[i], "--log") && i + 1 < argc)
			log = argv[++i];
		else if (!strcmp(argv[i], "--region") && i + 1 < argc)
			reg = argv[++i];
		else if (!strcmp(argv[i], "--drop-ack") && i + 1 < argc) {
			char *p = argv[++i];

			while (*p) {
				int v = (int)strtol(p, &p, 10);

				if (v >= 0 && v < 1024)
					drop[v] = 1;
				if (*p == ',')
					p++;
				else
					break;
			}
		} else if (!strcmp(argv[i], "--silent"))
			silent = 1;
		else if (!strcmp(argv[i], "--junk"))
			junk = 1;
		else if (!strcmp(argv[i], "--obfuscate"))
			obf = 1;
		else if (!strcmp(argv[i], "--runtime-ms") && i + 1 < argc)
			runtime_ms = atoi(argv[++i]);
		else if (!strcmp(argv[i], "--hangup-after-ms") && i + 1 < argc)
			hangup_ms = atoi(argv[++i]);
		else if (!strcmp(argv[i], "--sessions") && i + 1 < argc)
			sessions = atoi(argv[++i]);
		else {
			fprintf(stderr, "fake-dsp: bad argument %s\n", argv[i]);
			return 2;
		}
	}
	if (!sock || !log || strlen(sock) >= sizeof(a.sun_path))
		return 2;
	lg = fopen(log, "a");
	if (!lg)
		return 1;
	if (reg) {
		FILE *f = fopen(reg, "rb");

		if (!f)
			return 1;
		region = malloc(1 << 20);
		region_len = fread(region, 1, 1 << 20, f);
		fclose(f);
	}
	strcpy(a.sun_path, sock);
	unlink(sock);
	lfd = socket(AF_UNIX, SOCK_STREAM, 0);
	if (lfd < 0 || bind(lfd, (struct sockaddr *)&a, sizeof(a)) || listen(lfd, 4))
		return 1;
	ev("listening");
	while (sessions < 0 || n < sessions) {
		int fd = accept(lfd, NULL, NULL);

		if (fd < 0)
			continue;
		serve(fd, n == 0);
		n++;
	}
	unlink(sock);
	return 0;
}

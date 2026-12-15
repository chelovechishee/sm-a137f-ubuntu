// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * a13-gnssd: the device layer on /dev/stpgps (SPEC 2).
 *
 * open() powers GNSS on, close() powers it off; read() is a byte stream
 * with no frame boundaries; each write() carries whole frames. A reset
 * (system suspend, CONNSYS restart) shows as EIO after the queued bytes
 * and status 889 from ioctl 13: the session is over, close and reopen.
 *
 * For tests --device may name a unix stream socket (a fake DSP): then the
 * peer closing is the reset, and the ioctls fall back as on ENOTTY.
 *
 * Clean-room: written from SPEC.md (v1) section 2 only.
 */
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#include "gnssd.h"

int g_dev_opens, g_dev_closes;

int dev_open(struct dev *d, const char *path, struct trace *t)
{
	struct stat st;

	memset(d, 0, sizeof(*d));
	d->fd = -1;
	d->trace = t;
	if (stat(path, &st) == 0 && S_ISSOCK(st.st_mode)) {
		struct sockaddr_un a = { .sun_family = AF_UNIX };

		if (strlen(path) >= sizeof(a.sun_path)) {
			errno = ENAMETOOLONG;
			return -1;
		}
		strcpy(a.sun_path, path);
		d->fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
		if (d->fd < 0)
			return -1;
		if (connect(d->fd, (struct sockaddr *)&a, sizeof(a)) < 0) {
			int e = errno;

			close(d->fd);
			d->fd = -1;
			errno = e;
			return -1;
		}
		d->is_sock = 1;
	} else {
		d->fd = open(path, O_RDWR | O_NONBLOCK | O_CLOEXEC | O_NOCTTY);
		if (d->fd < 0)
			return -1;
	}
	g_dev_opens++;
	logmsg("device open: %s", path);
	trace_note(t, "device open");
	return 0;
}

/* Bytes read (>0), 0 when none are waiting, -1 when the session has ended. */
ssize_t dev_read(struct dev *d, uint8_t *buf, size_t n)
{
	ssize_t k;

	if (d->fd < 0 || d->ended)
		return -1;
	k = read(d->fd, buf, n);
	if (k > 0) {
		d->rx += (uint64_t)k;
		return k;
	}
	if (k < 0 && (errno == EAGAIN || errno == EINTR))
		return 0;
	if (k == 0 && !d->is_sock)
		return 0;       /* a character device with nothing queued */
	{
		int e = k < 0 ? errno : 0;
		int st = dev_status(d);

		d->ended = 1;
		d->reset = st == STPGPS_STATUS_RESET || st == STPGPS_STATUS_RESETTING;
		logmsg("device: session ended (%s, status %d)",
		       k == 0 ? "end of stream" : strerror(e), st);
		trace_note(d->trace, "device ended errno=%d status=%d", e, st);
	}
	return -1;
}

/* All n bytes in one write() where the device takes them (SPEC 3.5). */
int dev_write(struct dev *d, const uint8_t *p, size_t n)
{
	int64_t end = mono_ns() + 500000000LL;

	if (d->fd < 0 || d->ended)
		return -1;
	while (n) {
		ssize_t k = write(d->fd, p, n);

		if (k > 0) {
			d->tx += (uint64_t)k;
			p += k;
			n -= (size_t)k;
			continue;
		}
		if (k < 0 && (errno == EAGAIN || errno == EINTR)) {
			struct pollfd pf = { .fd = d->fd, .events = POLLOUT };

			if (mono_ns() > end)
				break;
			poll(&pf, 1, 20);
			continue;
		}
		if (k < 0 && (errno == EIO || errno == EPIPE || errno == ECONNRESET)) {
			d->ended = 1;
			d->reset = dev_status(d) == STPGPS_STATUS_RESET;
		}
		logmsg("device: write failed: %s", k < 0 ? strerror(errno) : "short");
		return -1;
	}
	if (n) {
		logmsg("device: write timed out");
		return -1;
	}
	return 0;
}

int dev_send(struct dev *d, uint8_t type, const uint8_t *data, size_t n)
{
	static uint8_t wire[FR_MAX_WIRE];
	size_t k;

	if (type > T_HOST_MAX) {        /* A8: 0x1D and up are never sent */
		logmsg("device: refusing to send type 0x%02x", type);
		return -1;
	}
	k = frame_encode(type, data, n, wire, sizeof(wire));
	if (!k)
		return -1;
	trace_frame(d->trace, 'W', type, 0, data, n);
	return dev_write(d, wire, k);
}

/* Type 0x05, one u16 word (SPEC 7). */
int dev_send_cmd(struct dev *d, uint16_t cmd)
{
	uint8_t w[2] = { (uint8_t)(cmd & 0xff), (uint8_t)(cmd >> 8) };

	return dev_send(d, T_CMD, w, 2);
}

/* ioctl 13: 0 ok, 889 after a reset; a test device answers 0. */
int dev_status(struct dev *d)
{
	int r;

	if (d->fd < 0)
		return -1;
	if (d->is_sock)
		return 0;
	r = ioctl(d->fd, STPGPS_IOC_STATUS, 0);
	if (r < 0)
		return errno == ENOTTY ? 0 : -1;
	return r;
}

/* ioctl 11: 1 = co-clock; -1 when unknown. */
int dev_coclock(struct dev *d)
{
	int r;

	if (d->fd < 0)
		return -1;
	if (d->is_sock)                 /* a test device stands in for our driver */
		return (int)env_num("A13_GNSSD_FAKE_COCLOCK", 1);
	r = ioctl(d->fd, STPGPS_IOC_COCLOCK, 0);
	return r < 0 ? -1 : r;
}

/* ioctl 28: {s64 boottime_ns, s64 arch counter}. Returns 0 from the driver,
 * 1 for our own CLOCK_BOOTTIME with no counter (a test device), -1 error. */
int dev_boottime(struct dev *d, int64_t *bt, int64_t *cnt)
{
	struct { int64_t boottime_ns, counter; } v;

	if (d->fd >= 0 && !d->is_sock && ioctl(d->fd, STPGPS_IOC_BOOTTIME, &v) == 0) {
		*bt = v.boottime_ns;
		*cnt = v.counter;
		return 0;
	}
	if (d->fd >= 0 && !d->is_sock && errno != ENOTTY)
		return -1;
	*bt = boot_ns();
	*cnt = 0;
	return 1;
}

/* Exactly once per open; a second call is a no-op. */
void dev_close(struct dev *d)
{
	if (d->fd < 0)
		return;
	close(d->fd);
	d->fd = -1;
	g_dev_closes++;
	logmsg("device closed (%llu bytes in, %llu out)",
	       (unsigned long long)d->rx, (unsigned long long)d->tx);
	trace_note(d->trace, "device closed rx=%llu tx=%llu",
		   (unsigned long long)d->rx, (unsigned long long)d->tx);
}

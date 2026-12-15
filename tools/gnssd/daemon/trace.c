// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * a13-gnssd: the trace recorder (--trace FILE, off by default).
 *
 * One line per frame, both ways, as the codec sees it (after un-stuffing,
 * before any de-obfuscation, so both SPEC 3.3 settings can be tried later):
 *   W <mono_ns> <boot_ns> <type> <n> <lenhi> <DATA hex>   host -> DSP
 *   R <mono_ns> <boot_ns> <type> <n> <lenhi> <DATA hex>   DSP -> host, good
 * boot_ns is CLOCK_BOOTTIME at arrival (SPEC 10, A12); lenhi is LEN's top
 * four bits as received, one hex digit (A10).
 *   # <mono_ns> <note>          session events, codec errors
 * The file is created 0600. It is device data: it stays on the phone.
 *
 * Clean-room: written from WRITER-BRIEF.md (item 5) and SPEC.md (v1).
 */
#include <fcntl.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <unistd.h>

#include "gnssd.h"

int trace_open(struct trace *t, const char *path)
{
	t->fd = open(path, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC | O_NOFOLLOW, 0600);
	if (t->fd < 0)
		return -1;
	if (fchmod(t->fd, 0600) < 0) {
		close(t->fd);
		t->fd = -1;
		return -1;
	}
	trace_note(t, "a13-gnssd trace v2");
	return 0;
}

static void wr(struct trace *t, const char *s, size_t n)
{
	while (n) {
		ssize_t k = write(t->fd, s, n);

		if (k <= 0)
			return;
		s += k;
		n -= (size_t)k;
	}
}

void trace_frame(struct trace *t, char dir, uint8_t type, uint8_t len_hi, const uint8_t *data,
		 size_t n)
{
	char *line;
	int k;

	if (!t || t->fd < 0)
		return;
	line = malloc(64 + 2 * n + 2);
	if (!line)
		return;
	k = sprintf(line, "%c %lld %lld %02x %zu %x ", dir, (long long)mono_ns(),
		    (long long)boot_ns(), type, n, len_hi & 15);
	hex_encode(data, n, line + k);
	k += (int)(2 * n);
	line[k++] = '\n';
	wr(t, line, (size_t)k);
	free(line);
}

void trace_note(struct trace *t, const char *fmt, ...)
{
	char line[512];
	va_list ap;
	int k;

	if (!t || t->fd < 0)
		return;
	k = snprintf(line, sizeof(line), "# %lld ", (long long)mono_ns());
	va_start(ap, fmt);
	k += vsnprintf(line + k, sizeof(line) - (size_t)k - 1, fmt, ap);
	va_end(ap);
	if (k > (int)sizeof(line) - 2)
		k = (int)sizeof(line) - 2;
	line[k++] = '\n';
	wr(t, line, (size_t)k);
}

void trace_close(struct trace *t)
{
	if (t && t->fd >= 0) {
		trace_note(t, "trace closed");
		close(t->fd);
		t->fd = -1;
	}
}

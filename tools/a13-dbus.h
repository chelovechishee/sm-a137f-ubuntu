/* SPDX-License-Identifier: GPL-2.0-or-later */
/*
 * a13-dbus.h: a small D-Bus client for our telephony daemons (a13-mm,
 * a13-callaudio), written from the D-Bus specification: the unix socket
 * transport, SASL EXTERNAL, the little-endian wire format, method calls,
 * replies, errors and signals. No file descriptor passing, no
 * introspection data beyond what the daemons write themselves.
 * Header only (static functions): each daemon is one .c file that
 * includes it, so tools/ builds them as before (gcc -static tools/X.c).
 *
 * Messages that arrive while a synchronous call waits for its reply are
 * queued and handed out by dbus_next() in order.
 */
#ifndef A13_DBUS_H
#define A13_DBUS_H
#pragma GCC diagnostic ignored "-Wunused-function"

#define _GNU_SOURCE
#include <errno.h>
#include <poll.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

enum { DBUS_CALL = 1, DBUS_RETURN = 2, DBUS_ERROR = 3, DBUS_SIGNAL = 4 };
#define DBUS_NO_REPLY 0x1

/* ---- writing ---- */

struct dw {
	uint8_t *b;
	size_t len, cap;
	int oom;
};

static void dw_room(struct dw *w, size_t n)
{
	if (w->len + n <= w->cap)
		return;
	size_t c = w->cap ? w->cap : 256;
	while (c < w->len + n)
		c *= 2;
	uint8_t *nb = realloc(w->b, c);
	if (!nb) {
		w->oom = 1;
		return;
	}
	w->b = nb;
	w->cap = c;
}

static void dw_raw(struct dw *w, const void *d, size_t n)
{
	dw_room(w, n);
	if (w->oom)
		return;
	memcpy(w->b + w->len, d, n);
	w->len += n;
}

static void dw_align(struct dw *w, size_t a)
{
	static const uint8_t z[8];
	size_t pad = (a - w->len % a) % a;
	dw_raw(w, z, pad);
}

static void dw_u8(struct dw *w, uint8_t v) { dw_raw(w, &v, 1); }
static void dw_u32(struct dw *w, uint32_t v) { dw_align(w, 4); dw_raw(w, &v, 4); }
static void dw_i32(struct dw *w, int32_t v) { dw_align(w, 4); dw_raw(w, &v, 4); }
static void dw_bool(struct dw *w, int v) { dw_u32(w, v ? 1 : 0); }

static void dw_str(struct dw *w, const char *s)
{
	if (!s)
		s = "";
	uint32_t n = strlen(s);
	dw_u32(w, n);
	dw_raw(w, s, n + 1);
}

static void dw_sig(struct dw *w, const char *s)
{
	uint8_t n = strlen(s);
	dw_u8(w, n);
	dw_raw(w, s, n + 1);
}

/* an array: dw_abegin returns a mark for dw_aend */
struct dmark {
	size_t lenpos, start;
};

static struct dmark dw_abegin(struct dw *w, size_t elem_align)
{
	struct dmark m;
	dw_u32(w, 0);
	m.lenpos = w->len - 4;
	dw_align(w, elem_align);
	m.start = w->len;
	return m;
}

static void dw_aend(struct dw *w, struct dmark m)
{
	if (w->oom)
		return;
	uint32_t n = w->len - m.start;
	memcpy(w->b + m.lenpos, &n, 4);
}

/* a dict entry {s v} of a{sv}, the variant's signature given */
static void dw_entry(struct dw *w, const char *key, const char *sig)
{
	dw_align(w, 8);
	dw_str(w, key);
	dw_sig(w, sig);
}

static void dw_kv_s(struct dw *w, const char *k, const char *v) { dw_entry(w, k, "s"); dw_str(w, v); }
static void dw_kv_o(struct dw *w, const char *k, const char *v) { dw_entry(w, k, "o"); dw_str(w, v); }
static void dw_kv_u(struct dw *w, const char *k, uint32_t v) { dw_entry(w, k, "u"); dw_u32(w, v); }
static void dw_kv_i(struct dw *w, const char *k, int32_t v) { dw_entry(w, k, "i"); dw_i32(w, v); }
static void dw_kv_b(struct dw *w, const char *k, int v) { dw_entry(w, k, "b"); dw_bool(w, v); }

/* an empty array of the given element type as a variant value */
static void dw_kv_empty(struct dw *w, const char *k, const char *sig, size_t elem_align)
{
	dw_entry(w, k, sig);
	dw_aend(w, dw_abegin(w, elem_align));
}

/* a string array (as) from a NULL-terminated list */
static void dw_strv(struct dw *w, const char *const *v)
{
	struct dmark m = dw_abegin(w, 4);
	for (; v && *v; v++)
		dw_str(w, *v);
	dw_aend(w, m);
}

/* ---- the message header ---- */

struct dmsg_out {
	struct dw w;
	size_t bodylenpos, bodystart;
};

static void dh_field(struct dw *w, uint8_t code, const char *sig, const char *s, uint32_t u)
{
	dw_align(w, 8);
	dw_u8(w, code);
	dw_sig(w, sig);
	if (sig[0] == 'u')
		dw_u32(w, u);
	else if (sig[0] == 'g')
		dw_sig(w, s);
	else
		dw_str(w, s);
}

/* starts a message; the body follows through m->w, then dmsg_finish */
static void dmsg_begin(struct dmsg_out *m, int type, uint8_t flags, uint32_t serial, const char *path,
		       const char *iface, const char *member, const char *dest, const char *errname,
		       uint32_t reply_serial, const char *sig)
{
	struct dw *w = &m->w;
	memset(m, 0, sizeof *m);
	dw_u8(w, 'l');
	dw_u8(w, type);
	dw_u8(w, flags);
	dw_u8(w, 1);
	dw_u32(w, 0);
	m->bodylenpos = 4;
	dw_u32(w, serial);
	struct dmark f = dw_abegin(w, 8);
	if (path)
		dh_field(w, 1, "o", path, 0);
	if (iface)
		dh_field(w, 2, "s", iface, 0);
	if (member)
		dh_field(w, 3, "s", member, 0);
	if (errname)
		dh_field(w, 4, "s", errname, 0);
	if (reply_serial)
		dh_field(w, 5, "u", NULL, reply_serial);
	if (dest)
		dh_field(w, 6, "s", dest, 0);
	if (sig && sig[0])
		dh_field(w, 8, "g", sig, 0);
	dw_aend(w, f);
	dw_align(w, 8);
	m->bodystart = w->len;
}

static void dmsg_finish(struct dmsg_out *m)
{
	if (m->w.oom)
		return;
	uint32_t n = m->w.len - m->bodystart;
	memcpy(m->w.b + m->bodylenpos, &n, 4);
}

/* ---- reading ---- */

struct dr {
	const uint8_t *b;	/* the whole message: alignment is from its start */
	size_t pos, end;
	int err;
};

static void dr_align(struct dr *r, size_t a)
{
	size_t p = (r->pos + a - 1) / a * a;
	if (p > r->end)
		r->err = 1;
	else
		r->pos = p;
}

static uint8_t dr_u8(struct dr *r)
{
	if (r->err || r->pos + 1 > r->end) {
		r->err = 1;
		return 0;
	}
	return r->b[r->pos++];
}

static uint32_t dr_u32(struct dr *r)
{
	uint32_t v = 0;
	dr_align(r, 4);
	if (r->err || r->pos + 4 > r->end) {
		r->err = 1;
		return 0;
	}
	memcpy(&v, r->b + r->pos, 4);
	r->pos += 4;
	return v;
}

/* a string or object path: pointer into the message (NUL-terminated) */
static const char *dr_str(struct dr *r)
{
	uint32_t n = dr_u32(r);
	if (r->err || n > r->end - r->pos || r->pos + n >= r->end || r->b[r->pos + n]) {
		r->err = 1;
		return "";
	}
	const char *s = (const char *)r->b + r->pos;
	r->pos += n + 1;
	return s;
}

static const char *dr_sig(struct dr *r)
{
	uint8_t n = dr_u8(r);
	if (r->err || r->pos + n >= r->end || r->b[r->pos + n]) {
		r->err = 1;
		return "";
	}
	const char *s = (const char *)r->b + r->pos;
	r->pos += n + 1;
	return s;
}

static size_t sig_align(char c)
{
	switch (c) {
	case 'y': case 'g': case 'v': return 1;
	case 'n': case 'q': return 2;
	case 'x': case 't': case 'd': case '(': case '{': return 8;
	default: return 4;
	}
}

/* the end of one complete type in a signature */
static const char *sig_next(const char *s)
{
	if (*s == 'a')
		return sig_next(s + 1);
	if (*s == '(' || *s == '{') {
		char open = *s, close = open == '(' ? ')' : '}';
		int depth = 0;
		for (; *s; s++) {
			if (*s == open)
				depth++;
			else if (*s == close && !--depth)
				return s + 1;
		}
		return s;
	}
	return *s ? s + 1 : s;
}

/* skips one value of the complete type at *sig, advancing *sig */
static void dr_skip(struct dr *r, const char **sig, int depth)
{
	const char *s = *sig;
	if (depth > 32 || !*s) {
		r->err = 1;
		return;
	}
	*sig = sig_next(s);
	switch (*s) {
	case 'y': dr_u8(r); break;
	case 'n': case 'q': dr_align(r, 2); if (r->pos + 2 > r->end) r->err = 1; else r->pos += 2; break;
	case 'b': case 'i': case 'u': case 'h': dr_u32(r); break;
	case 'x': case 't': case 'd': dr_align(r, 8); if (r->pos + 8 > r->end) r->err = 1; else r->pos += 8; break;
	case 's': case 'o': dr_str(r); break;
	case 'g': dr_sig(r); break;
	case 'v': {
		const char *vs = dr_sig(r);
		if (!r->err)
			dr_skip(r, &vs, depth + 1);
		break;
	}
	case 'a': {
		uint32_t n = dr_u32(r);
		dr_align(r, sig_align(s[1]));
		if (r->err || n > r->end - r->pos) {
			r->err = 1;
			break;
		}
		r->pos += n;
		break;
	}
	case '(': case '{': {
		dr_align(r, 8);
		const char *in = s + 1;
		while (!r->err && *in && *in != ')' && *in != '}')
			dr_skip(r, &in, depth + 1);
		break;
	}
	default:
		r->err = 1;
	}
}

/* an incoming message */
struct dmsg {
	uint8_t *buf;
	size_t len;
	int type, flags;
	uint32_t serial, reply_serial;
	const char *path, *iface, *member, *errname, *dest, *sender, *sig;
	struct dr body;
};

static int dmsg_parse(struct dmsg *m)
{
	struct dr r = { m->buf, 0, m->len, 0 };
	if (m->len < 16 || m->buf[0] != 'l')
		return -1;
	m->type = m->buf[1];
	m->flags = m->buf[2];
	r.pos = 4;
	uint32_t bodylen = dr_u32(&r);
	m->serial = dr_u32(&r);
	m->path = m->iface = m->member = m->errname = m->dest = m->sender = NULL;
	m->sig = "";
	m->reply_serial = 0;
	uint32_t flen = dr_u32(&r);
	size_t fend = r.pos + flen;
	if (r.err || fend > m->len)
		return -1;
	while (!r.err && r.pos < fend) {
		dr_align(&r, 8);
		if (r.pos >= fend)
			break;
		uint8_t code = dr_u8(&r);
		const char *vs = dr_sig(&r);
		if (r.err)
			break;
		if (!strcmp(vs, "s") || !strcmp(vs, "o")) {
			const char *v = dr_str(&r);
			switch (code) {
			case 1: m->path = v; break;
			case 2: m->iface = v; break;
			case 3: m->member = v; break;
			case 4: m->errname = v; break;
			case 6: m->dest = v; break;
			case 7: m->sender = v; break;
			}
		} else if (!strcmp(vs, "u")) {
			uint32_t v = dr_u32(&r);
			if (code == 5)
				m->reply_serial = v;
		} else if (!strcmp(vs, "g")) {
			const char *v = dr_sig(&r);
			if (code == 8)
				m->sig = v;
		} else
			dr_skip(&r, &vs, 0);
	}
	r.pos = fend;
	dr_align(&r, 8);
	if (r.err || r.pos + bodylen != m->len)
		return -1;
	m->body = (struct dr){ m->buf, r.pos, m->len, 0 };
	return 0;
}

/* ---- the connection ---- */

#define DBUS_QMAX 64

struct dbus {
	int fd;
	uint32_t serial;
	char unique[64];
	uint8_t *in;
	size_t inlen, incap;
	struct dmsg queue[DBUS_QMAX];
	int qn;
};

static int dbus_write_all(struct dbus *c, const void *d, size_t n)
{
	const uint8_t *p = d;
	while (n) {
		ssize_t k = send(c->fd, p, n, MSG_NOSIGNAL);
		if (k < 0 && errno == EINTR)
			continue;
		if (k < 0 && errno == EAGAIN) {
			struct pollfd pf = { c->fd, POLLOUT, 0 };
			if (poll(&pf, 1, 5000) <= 0)
				return -1;
			continue;
		}
		if (k <= 0)
			return -1;
		p += k;
		n -= k;
	}
	return 0;
}

static int dbus_send(struct dbus *c, struct dmsg_out *m)
{
	dmsg_finish(m);
	int r = m->w.oom ? -1 : dbus_write_all(c, m->w.b, m->w.len);
	free(m->w.b);
	m->w.b = NULL;
	return r;
}

/* the size of a complete message at the start of buf, 0 if not yet complete */
static size_t dbus_msg_size(const uint8_t *b, size_t n)
{
	if (n < 16)
		return 0;
	uint32_t bodylen, flen;
	memcpy(&bodylen, b + 4, 4);
	memcpy(&flen, b + 12, 4);
	size_t h = 16 + (size_t)flen;
	h = (h + 7) / 8 * 8;
	size_t total = h + bodylen;
	if (total > 64u << 20)
		return (size_t)-1;
	return n >= total ? total : 0;
}

/* reads what is there; returns -1 when the connection is gone */
static int dbus_fill(struct dbus *c, int timeout_ms)
{
	struct pollfd pf = { c->fd, POLLIN, 0 };
	if (timeout_ms >= 0) {
		int k = poll(&pf, 1, timeout_ms);
		if (k <= 0)
			return k < 0 && errno != EINTR ? -1 : 0;
	}
	if (c->incap - c->inlen < 65536) {
		size_t nc = c->incap ? c->incap * 2 : 131072;
		uint8_t *nb = realloc(c->in, nc);
		if (!nb)
			return -1;
		c->in = nb;
		c->incap = nc;
	}
	ssize_t k = recv(c->fd, c->in + c->inlen, c->incap - c->inlen, MSG_DONTWAIT);
	if (k == 0)
		return -1;
	if (k < 0)
		return errno == EAGAIN || errno == EINTR ? 0 : -1;
	c->inlen += k;
	return 1;
}

/* takes one complete message out of the input buffer: 1, 0 none, -1 broken */
static int dbus_take(struct dbus *c, struct dmsg *m)
{
	size_t n = dbus_msg_size(c->in, c->inlen);
	if (n == (size_t)-1)
		return -1;
	if (!n)
		return 0;
	memset(m, 0, sizeof *m);
	m->buf = malloc(n);
	if (!m->buf)
		return -1;
	memcpy(m->buf, c->in, n);
	m->len = n;
	memmove(c->in, c->in + n, c->inlen - n);
	c->inlen -= n;
	if (dmsg_parse(m) < 0) {
		free(m->buf);
		m->buf = NULL;
		return -1;
	}
	return 1;
}

static void dmsg_free(struct dmsg *m)
{
	free(m->buf);
	m->buf = NULL;
}

/* the next message (queued first): 1, 0 none yet, -1 connection gone */
static int dbus_next(struct dbus *c, struct dmsg *m)
{
	if (c->qn) {
		*m = c->queue[0];
		memmove(c->queue, c->queue + 1, --c->qn * sizeof c->queue[0]);
		dmsg_parse(m);	/* pointers into its own buffer: still valid, body reset */
		return 1;
	}
	int k = dbus_take(c, m);
	if (k)
		return k;
	if (dbus_fill(c, -1) < 0)
		return -1;
	return dbus_take(c, m);
}

/* a method call and its reply (or error), other messages queued */
static int dbus_call(struct dbus *c, struct dmsg_out *out, uint32_t serial, struct dmsg *reply, int timeout_ms)
{
	if (dbus_send(c, out) < 0)
		return -1;
	struct timespec t0, t;
	clock_gettime(CLOCK_MONOTONIC, &t0);
	for (;;) {
		struct dmsg m;
		int k;
		while ((k = dbus_take(c, &m)) > 0) {
			if ((m.type == DBUS_RETURN || m.type == DBUS_ERROR) && m.reply_serial == serial) {
				*reply = m;
				return 0;
			}
			if (c->qn < DBUS_QMAX)
				c->queue[c->qn++] = m;
			else
				dmsg_free(&m);
		}
		if (k < 0)
			return -1;
		clock_gettime(CLOCK_MONOTONIC, &t);
		long left = timeout_ms - ((t.tv_sec - t0.tv_sec) * 1000 + (t.tv_nsec - t0.tv_nsec) / 1000000);
		if (left <= 0)
			return -1;
		if (dbus_fill(c, (int)left) < 0)
			return -1;
	}
}

static uint32_t dbus_serial(struct dbus *c)
{
	if (++c->serial == 0)
		c->serial = 1;
	return c->serial;
}

/* a call to the bus itself with one string argument (or none) */
static int dbus_bus_call(struct dbus *c, const char *member, const char *sig, const char *s1, uint32_t u2,
			 struct dmsg *reply)
{
	struct dmsg_out o;
	uint32_t serial = dbus_serial(c);
	dmsg_begin(&o, DBUS_CALL, 0, serial, "/org/freedesktop/DBus", "org.freedesktop.DBus", member,
		   "org.freedesktop.DBus", NULL, 0, sig);
	if (sig && sig[0] == 's')
		dw_str(&o.w, s1);
	if (sig && sig[0] && sig[1] == 'u')
		dw_u32(&o.w, u2);
	if (dbus_call(c, &o, serial, reply, 10000) < 0)
		return -1;
	if (reply->type == DBUS_ERROR) {
		dmsg_free(reply);
		return -1;
	}
	return 0;
}

/* connects and authenticates; bus: "system", "session" or a socket path */
static int dbus_open(struct dbus *c, const char *bus)
{
	char path[108];
	memset(c, 0, sizeof *c);
	c->fd = -1;
	if (!strcmp(bus, "system")) {
		const char *e = getenv("DBUS_SYSTEM_BUS_ADDRESS");
		snprintf(path, sizeof path, "%s",
			 e && !strncmp(e, "unix:path=", 10) ? e + 10 : "/run/dbus/system_bus_socket");
	} else if (!strcmp(bus, "session")) {
		const char *e = getenv("DBUS_SESSION_BUS_ADDRESS");
		if (e && !strncmp(e, "unix:path=", 10))
			snprintf(path, sizeof path, "%s", e + 10);
		else {
			const char *x = getenv("XDG_RUNTIME_DIR");
			if (!x)
				return -1;
			snprintf(path, sizeof path, "%s/bus", x);
		}
	} else
		snprintf(path, sizeof path, "%s", bus);
	char *comma = strchr(path, ',');	/* unix:path=...,guid=... */
	if (comma)
		*comma = 0;
	c->fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
	if (c->fd < 0)
		return -1;
	struct sockaddr_un a = { .sun_family = AF_UNIX };
	snprintf(a.sun_path, sizeof a.sun_path, "%s", path);
	if (connect(c->fd, (struct sockaddr *)&a, sizeof a) < 0)
		goto fail;
	char line[256], uid[32], hex[64] = "";
	snprintf(uid, sizeof uid, "%u", (unsigned)getuid());
	for (int i = 0; uid[i]; i++)
		sprintf(hex + 2 * i, "%02x", uid[i]);
	int n = snprintf(line, sizeof line, "%cAUTH EXTERNAL %s\r\n", 0, hex);
	if (dbus_write_all(c, line, n) < 0)
		goto fail;
	size_t got = 0;
	while (got < sizeof line - 1 && !memchr(line, '\n', got)) {
		struct pollfd pf = { c->fd, POLLIN, 0 };
		if (poll(&pf, 1, 5000) <= 0)
			goto fail;
		ssize_t k = recv(c->fd, line + got, sizeof line - 1 - got, 0);
		if (k <= 0)
			goto fail;
		got += k;
	}
	line[got] = 0;
	if (strncmp(line, "OK ", 3))
		goto fail;
	if (dbus_write_all(c, "BEGIN\r\n", 7) < 0)
		goto fail;
	struct dmsg r;
	if (dbus_bus_call(c, "Hello", "", NULL, 0, &r) < 0)
		goto fail;
	snprintf(c->unique, sizeof c->unique, "%s", dr_str(&r.body));
	dmsg_free(&r);
	return 0;
fail:
	close(c->fd);
	c->fd = -1;
	return -1;
}

/* the well-known name: 0 when we own it */
static int dbus_request_name(struct dbus *c, const char *name)
{
	struct dmsg r;
	if (dbus_bus_call(c, "RequestName", "su", name, 4 /* DO_NOT_QUEUE */, &r) < 0)
		return -1;
	uint32_t res = dr_u32(&r.body);
	dmsg_free(&r);
	return res == 1 || res == 4 ? 0 : -1;
}

static int dbus_add_match(struct dbus *c, const char *rule)
{
	struct dmsg r;
	if (dbus_bus_call(c, "AddMatch", "s", rule, 0, &r) < 0)
		return -1;
	dmsg_free(&r);
	return 0;
}

/* the uid behind a unique name, -1 if unknown */
static long dbus_caller_uid(struct dbus *c, const char *sender)
{
	static struct { char name[48]; long uid; } cache[32];
	static int next;
	if (!sender)
		return -1;
	for (int i = 0; i < 32; i++)
		if (cache[i].name[0] && !strcmp(cache[i].name, sender))
			return cache[i].uid;
	struct dmsg r;
	if (dbus_bus_call(c, "GetConnectionUnixUser", "s", sender, 0, &r) < 0)
		return -1;
	long uid = dr_u32(&r.body);
	dmsg_free(&r);
	snprintf(cache[next].name, sizeof cache[next].name, "%s", sender);
	cache[next].uid = uid;
	next = (next + 1) % 32;
	return uid;
}

/* replies */
static void dbus_reply_begin(struct dbus *c, struct dmsg_out *o, const struct dmsg *m, const char *sig)
{
	dmsg_begin(o, DBUS_RETURN, DBUS_NO_REPLY, dbus_serial(c), NULL, NULL, NULL, m->sender, NULL, m->serial, sig);
}

static void dbus_reply_empty(struct dbus *c, const struct dmsg *m)
{
	if (m->flags & DBUS_NO_REPLY)
		return;
	struct dmsg_out o;
	dbus_reply_begin(c, &o, m, "");
	dbus_send(c, &o);
}

static void dbus_reply_error(struct dbus *c, const struct dmsg *m, const char *name, const char *text)
{
	if (m->flags & DBUS_NO_REPLY)
		return;
	struct dmsg_out o;
	dmsg_begin(&o, DBUS_ERROR, DBUS_NO_REPLY, dbus_serial(c), NULL, NULL, NULL, m->sender, name, m->serial, "s");
	dw_str(&o.w, text);
	dbus_send(c, &o);
}

static void dbus_signal_begin(struct dbus *c, struct dmsg_out *o, const char *path, const char *iface,
			      const char *member, const char *sig)
{
	dmsg_begin(o, DBUS_SIGNAL, DBUS_NO_REPLY, dbus_serial(c), path, iface, member, NULL, NULL, 0, sig);
}

/* hex for strings on our private sockets (numbers, texts never in clear) */
static void hex_enc(const char *s, size_t n, char *out)
{
	static const char h[] = "0123456789abcdef";
	for (size_t i = 0; i < n; i++) {
		out[2 * i] = h[(uint8_t)s[i] >> 4];
		out[2 * i + 1] = h[(uint8_t)s[i] & 15];
	}
	out[2 * n] = 0;
	if (!n)
		strcpy(out, "-");
}

static size_t hex_dec(const char *in, char *out, size_t room)
{
	size_t o = 0;
	if (!strcmp(in, "-")) {
		out[0] = 0;
		return 0;
	}
	for (; in[0] && in[1] && o + 1 < room; in += 2) {
		int a = in[0] <= '9' ? in[0] - '0' : (in[0] | 32) - 'a' + 10;
		int b = in[1] <= '9' ? in[1] - '0' : (in[1] | 32) - 'a' + 10;
		if (a < 0 || a > 15 || b < 0 || b > 15)
			break;
		out[o++] = a << 4 | b;
	}
	out[o] = 0;
	return o;
}

#endif

// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * libgnss-shim.so: preloaded (LD_PRELOAD) into Samsung's mnld and into our
 * a13-gnss-client, inside the small Android root of a13-gnss-run. Android's
 * init, property service, logd and service managers are not there, so:
 *
 *  - properties: property_get, __system_property_get and the prop_info
 *    calls (find, read, read_callback) answer from the file named by
 *    A13_GNSS_PROPS (default /gnss/props.txt, key=value lines); sets are
 *    kept in memory. Each key is logged once ("[prop]").
 *  - logging: liblog's print/write calls go to stderr, one line each, with
 *    the seconds since start; lines below A13_GNSS_LOGLEVEL (default 3,
 *    debug) are dropped.
 *  - mnld's sensor fusion asks HIDL for the sensor service; without
 *    hwbinder libhidl would abort, so ISensorManager::getService returns
 *    null here (mnld then runs without sensors, as it does on a failure).
 *  - tracing ("[dev]"): open/close/ioctl/read/write on /dev/ nodes, with
 *    their results and errno, so the first runs show what mnld asks of our
 *    kernel driver (/dev/stpgps) and what it gets. Reads and writes are
 *    counted, the first ones and every power of two logged with their size
 *    and first bytes (the receiver's boot traffic, not positions).
 *  - three ioctls answered as Android's driver did where ours differs
 *    (android_answer below; A13_GNSS_ANDROID_IOCTLS=0 turns that off).
 *
 * Built without bionic headers (bionic.h); our own code.
 */
#include "bionic.h"

#define O_CREAT_OR_TMPFILE (O_CREAT | 020000000)

static ssize_t (*real_write)(int, const void *, size_t);
static ssize_t (*real_read)(int, void *, size_t);
static ssize_t (*real_read_chk)(int, void *, size_t, size_t);
static ssize_t (*real_write_chk)(int, const void *, size_t, size_t);
static int (*real_open)(const char *, int, ...);
static int (*real_open_2)(const char *, int);
static int (*real_close)(int);
static int (*real_ioctl)(int, int, ...);
static int loglevel = 3;
static struct timespec t0;

static void init(void)
{
	if (real_write)
		return;
	real_read = dlsym(RTLD_NEXT, "read");
	real_read_chk = dlsym(RTLD_NEXT, "__read_chk");
	real_write_chk = dlsym(RTLD_NEXT, "__write_chk");
	real_open = dlsym(RTLD_NEXT, "open");
	real_open_2 = dlsym(RTLD_NEXT, "__open_2");
	real_close = dlsym(RTLD_NEXT, "close");
	real_ioctl = dlsym(RTLD_NEXT, "ioctl");
	char *l = getenv("A13_GNSS_LOGLEVEL");
	if (l)
		loglevel = atoi(l);
	clock_gettime(CLOCK_MONOTONIC, &t0);
	real_write = dlsym(RTLD_NEXT, "write");
}

__attribute__((constructor)) static void shim_ctor(void) { init(); }

static void say(const char *fmt, ...)
{
	char m[1024];
	struct timespec t;
	init();
	clock_gettime(CLOCK_MONOTONIC, &t);
	long ms = (t.tv_sec - t0.tv_sec) * 1000 + (t.tv_nsec - t0.tv_nsec) / 1000000;
	int n = snprintf(m, sizeof m, "%5ld.%03ld ", ms / 1000, ms % 1000);
	va_list a;
	va_start(a, fmt);
	vsnprintf(m + n, sizeof m - n - 1, fmt, a);
	va_end(a);
	n = strlen(m);
	if (n && m[n - 1] != '\n')
		m[n++] = '\n';
	real_write(2, m, n);
}

/* ---- properties ---- */

#define MAXP 512
static char pbuf[32768];
static char *pk[MAXP], *pv[MAXP];
static int np = -1;
static pthread_mutex_t plock = PTHREAD_MUTEX_INITIALIZER;
static char setk[64][96], setv[64][96];
static int nset;
static char seen[256][64];
static int nseen;

static void cpy(char *d, const char *s, int max)
{
	int i = 0;
	while (s && s[i] && i < max - 1) {
		d[i] = s[i];
		i++;
	}
	d[i] = 0;
}

static void load(void)
{
	np = 0;
	const char *path = getenv("A13_GNSS_PROPS");
	int fd = real_open(path ? path : "/gnss/props.txt", O_RDONLY | O_CLOEXEC);
	if (fd < 0)
		return;
	ssize_t n = real_read(fd, pbuf, sizeof pbuf - 1);
	real_close(fd);
	if (n <= 0)
		return;
	pbuf[n] = 0;
	char *p = pbuf;
	while (*p && np < MAXP) {
		char *line = p, *e = p;
		while (*e && *e != '\n')
			e++;
		if (*e)
			*e++ = 0;
		p = e;
		if (*line == '#')
			continue;
		char *q = line;
		while (*q && *q != '=')
			q++;
		if (*q != '=')
			continue;
		*q = 0;
		pk[np] = line;
		pv[np] = q + 1;
		np++;
	}
}

/* the value (or 0); logs a key the first time it is asked for */
static const char *lookup(const char *key)
{
	const char *r = 0;
	int i, first = 1;
	init();
	pthread_mutex_lock(&plock);
	if (np < 0)
		load();
	for (i = nset - 1; i >= 0 && !r; i--)
		if (!strcmp(setk[i], key))
			r = setv[i];
	for (i = 0; i < np && !r; i++)
		if (!strcmp(pk[i], key))
			r = pv[i];
	for (i = 0; i < nseen; i++)
		if (!strncmp(seen[i], key, sizeof seen[i] - 1))
			first = 0;
	if (first && nseen < 256)
		cpy(seen[nseen++], key, sizeof seen[0]);
	pthread_mutex_unlock(&plock);
	if (first)
		say("[prop] get %s = '%s'%s", key, r ? r : "", r ? "" : " (not set)");
	return r;
}

int property_get(const char *key, char *value, const char *def)
{
	const char *r = lookup(key);
	if (!r)
		r = def;
	cpy(value, r ? r : "", 92);
	return strlen(value);
}

int property_set(const char *key, const char *value)
{
	init();
	say("[prop] set %s = '%s'", key, value);
	pthread_mutex_lock(&plock);
	int i;
	for (i = 0; i < nset; i++)
		if (!strcmp(setk[i], key))
			break;
	if (i < 64) {
		cpy(setk[i], key, 96);
		cpy(setv[i], value, 96);
		if (i == nset)
			nset++;
	}
	pthread_mutex_unlock(&plock);
	return 0;
}

int __system_property_get(const char *key, char *value)
{
	const char *r = lookup(key);
	cpy(value, r ? r : "", 92);
	return strlen(value);
}

int __system_property_set(const char *key, const char *value)
{
	return property_set(key, value);
}

/*
 * libbase's GetProperty (fs_mgr's fstab lookup in libnvram, libhidl) goes
 * through prop_info handles: ours are slots holding the key, the value is
 * looked up again on each read
 */
struct prop_info { char key[96]; };
static struct prop_info infos[128];
static int ninfos;

const struct prop_info *__system_property_find(const char *key)
{
	if (!lookup(key))
		return 0;
	pthread_mutex_lock(&plock);
	int i;
	for (i = 0; i < ninfos; i++)
		if (!strcmp(infos[i].key, key))
			break;
	if (i == ninfos && ninfos < 128)
		cpy(infos[ninfos++].key, key, sizeof infos[0].key);
	pthread_mutex_unlock(&plock);
	return i < 128 ? &infos[i] : 0;
}

void __system_property_read_callback(const struct prop_info *pi,
				     void (*cb)(void *, const char *, const char *, uint32_t),
				     void *cookie)
{
	const char *r = lookup(pi->key);
	cb(cookie, pi->key, r ? r : "", 0);
}

int __system_property_read(const struct prop_info *pi, char *name, char *value)
{
	const char *r = lookup(pi->key);
	if (name)
		cpy(name, pi->key, 32);
	cpy(value, r ? r : "", 92);
	return strlen(value);
}

uint32_t __system_property_serial(const struct prop_info *pi)
{
	(void)pi;
	return 0;
}

/* ---- liblog ---- */

static int vlog(int prio, const char *tag, const char *fmt, va_list a)
{
	if (prio < loglevel)
		return 0;
	char m[1000];
	vsnprintf(m, sizeof m, fmt, a);
	say("[%d %s] %s", prio, tag ? tag : "?", m);
	return 1;
}

int __android_log_print(int prio, const char *tag, const char *fmt, ...)
{
	va_list a;
	va_start(a, fmt);
	int r = vlog(prio, tag, fmt, a);
	va_end(a);
	return r;
}

int __android_log_buf_print(int id, int prio, const char *tag, const char *fmt, ...)
{
	(void)id;
	va_list a;
	va_start(a, fmt);
	int r = vlog(prio, tag, fmt, a);
	va_end(a);
	return r;
}

int __android_log_vprint(int prio, const char *tag, const char *fmt, va_list a)
{
	return vlog(prio, tag, fmt, a);
}

int __android_log_write(int prio, const char *tag, const char *msg)
{
	return __android_log_print(prio, tag, "%s", msg);
}

int __android_log_buf_write(int id, int prio, const char *tag, const char *msg)
{
	(void)id;
	return __android_log_print(prio, tag, "%s", msg);
}

/* ---- no sensor service (HIDL): sp<ISensorManager> comes back null ---- */

void sensor_get_service(void **ret, const void *name, int stub) __asm__(
	"_ZN7android10frameworks13sensorservice4V1_014ISensorManager10getServiceERKNSt3__112basic_stringIcNS4_11char_traitsIcEENS4_9allocatorIcEEEEb");
void sensor_get_service(void **ret, const void *name, int stub)
{
	(void)name;
	(void)stub;
	say("[shim] ISensorManager::getService: none (no hwbinder here)");
	*ret = 0;
}

/* ---- tracing of /dev nodes ---- */

struct tfd {
	int fd;
	char path[28];
	unsigned long long rx, tx;
	unsigned nrd, nwr;
};
static struct tfd tf[32];
static pthread_mutex_t tlock = PTHREAD_MUTEX_INITIALIZER;

static int quiet(const char *p)
{
	return !strcmp(p, "/dev/null") || !strcmp(p, "/dev/urandom") ||
	       !strcmp(p, "/dev/random") || !strcmp(p, "/dev/zero");
}

static struct tfd *find(int fd)
{
	if (fd < 0)
		return 0;
	for (int i = 0; i < 32; i++)
		if (tf[i].path[0] && tf[i].fd == fd)
			return &tf[i];
	return 0;
}

static void opened(const char *path, int flags, int fd)
{
	if (strncmp(path, "/dev/", 5) || quiet(path))
		return;
	int e = errno;
	if (fd < 0) {
		say("[dev] open %s flags 0x%x: %s", path, flags, strerror(e));
		errno = e;
		return;
	}
	say("[dev] open %s flags 0x%x = fd %d", path, flags, fd);
	pthread_mutex_lock(&tlock);
	for (int i = 0; i < 32; i++)
		if (!tf[i].path[0]) {
			memset(&tf[i], 0, sizeof tf[i]);
			tf[i].fd = fd;
			cpy(tf[i].path, path, sizeof tf[i].path);
			break;
		}
	pthread_mutex_unlock(&tlock);
	errno = e;
}

int open(const char *path, int flags, ...)
{
	int mode = 0;
	init();
	if (flags & O_CREAT_OR_TMPFILE) {
		va_list a;
		va_start(a, flags);
		mode = va_arg(a, int);
		va_end(a);
	}
	int fd = real_open(path, flags, mode);
	opened(path, flags, fd);
	return fd;
}

int __open_2(const char *path, int flags)
{
	init();
	int fd = real_open_2(path, flags);
	opened(path, flags, fd);
	return fd;
}

int close(int fd)
{
	init();
	struct tfd *t = find(fd);
	if (t) {
		say("[dev] close %s: %llu bytes read in %u reads, %llu written in %u writes",
		    t->path, t->rx, t->nrd, t->tx, t->nwr);
		pthread_mutex_lock(&tlock);
		t->path[0] = 0;
		pthread_mutex_unlock(&tlock);
	}
	return real_close(fd);
}

static int pow2(unsigned n)
{
	return n <= 8 || !(n & (n - 1));
}

static void xfer(struct tfd *t, int out, const void *buf, ssize_t r)
{
	int e = errno;
	if (r < 0) {
		if (e != 11)	/* EAGAIN: a poll loop, not news */
			say("[dev] %s %s: %s", out ? "write" : "read", t->path, strerror(e));
		errno = e;
		return;
	}
	unsigned n;
	if (out) {
		t->tx += r;
		n = ++t->nwr;
	} else {
		t->rx += r;
		n = ++t->nrd;
	}
	if (pow2(n)) {
		const unsigned char *b = buf;
		char h[3 * 8 + 1] = "";
		for (int i = 0; i < r && i < 8; i++)
			snprintf(h + 3 * i, 4, " %02x", b[i]);
		say("[dev] %s %s #%u: %ld bytes:%s (total %llu)", out ? "write" : "read",
		    t->path, n, (long)r, h, out ? t->tx : t->rx);
	}
	errno = e;
}

ssize_t read(int fd, void *buf, size_t n)
{
	init();
	ssize_t r = real_read(fd, buf, n);
	struct tfd *t = find(fd);
	if (t)
		xfer(t, 0, buf, r);
	return r;
}

ssize_t __read_chk(int fd, void *buf, size_t n, size_t bufsz)
{
	init();
	ssize_t r = real_read_chk(fd, buf, n, bufsz);
	struct tfd *t = find(fd);
	if (t)
		xfer(t, 0, buf, r);
	return r;
}

ssize_t write(int fd, const void *buf, size_t n)
{
	init();
	ssize_t r = real_write(fd, buf, n);
	struct tfd *t = fd > 2 ? find(fd) : 0;
	if (t)
		xfer(t, 1, buf, r);
	return r;
}

ssize_t __write_chk(int fd, const void *buf, size_t n, size_t bufsz)
{
	init();
	ssize_t r = real_write_chk(fd, buf, n, bufsz);
	struct tfd *t = fd > 2 ? find(fd) : 0;
	if (t)
		xfer(t, 1, buf, r);
	return r;
}

/* the commands whose argument points at what the driver fills in */
static int outsize(int cmd)
{
	switch (cmd) {
	case 7: case 8:	/* hw / fw version, u32 */
		return 4;
	case 28:	/* boot time: two s64 */
		return 16;
	}
	return 0;
}

/*
 * Where our driver (stage 1) answers differently from MediaTek's on this
 * phone, answer as Android's did, unless A13_GNSS_ANDROID_IOCTLS=0:
 *  11 co-clock: WMT_SOC.cfg's co_clock_flag=1 (the GNSS clock comes from the
 *     modem's 26 MHz crystal); ours says 0, which mnld takes for a TCXO
 *  16 LNA pin: WMT_SOC.cfg's wmt_gps_lna_pin=0, copied out, 0
 *   9 efuse: not on this SoC, 0
 * Each is logged with what the driver said.
 */
static int android_answer(const char *path, int cmd, void *arg, int r, int e)
{
	static int on = -1;
	if (on < 0) {
		char *v = getenv("A13_GNSS_ANDROID_IOCTLS");
		on = !v || atoi(v) != 0;
	}
	if (!on || strcmp(path, "/dev/stpgps"))
		return -2;
	int want;
	if (cmd == 11)
		want = 1;
	else if ((cmd == 16 || cmd == 9) && r < 0 && e == 25 /* ENOTTY */)
		want = 0;
	else
		return -2;
	if (cmd == 16) {
		if (!arg)
			return -2;
		*(uint32_t *)arg = 0;
	}
	say("[dev] ioctl %s cmd %d: the driver said %d%s%s, answered %d as Android's driver",
	    path, cmd, r, r < 0 ? " " : "", r < 0 ? strerror(e) : "", want);
	return want;
}

int ioctl(int fd, int cmd, ...)
{
	va_list a;
	va_start(a, cmd);
	void *arg = va_arg(a, void *);
	va_end(a);
	init();
	int r = real_ioctl(fd, cmd, arg);
	struct tfd *t = find(fd);
	if (t) {
		int e = errno;
		int w = android_answer(t->path, cmd, arg, r, e);
		if (w != -2)
			return w;
		char v[64] = "";
		int sz = outsize(cmd);
		if (r >= 0 && sz == 4 && arg)
			snprintf(v, sizeof v, " -> 0x%08x", *(uint32_t *)arg);
		else if (r >= 0 && sz == 16 && arg)
			snprintf(v, sizeof v, " -> %lld, %lld", ((long long *)arg)[0],
				 ((long long *)arg)[1]);
		if (r < 0)
			say("[dev] ioctl %s cmd %d (0x%x) arg %p = %d: %s", t->path, cmd, cmd,
			    arg, r, strerror(e));
		else
			say("[dev] ioctl %s cmd %d (0x%x) arg %p = %d%s", t->path, cmd, cmd,
			    arg, r, v);
		errno = e;
	}
	return r;
}

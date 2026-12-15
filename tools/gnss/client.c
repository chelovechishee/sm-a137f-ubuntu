// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * a13-gnss-client: drives the phone's GNSS through Samsung's own GPS HAL
 * (/vendor/lib/hw/gps.default.so, MediaTek's, 32-bit), which talks to
 * mnld over abstract datagram sockets. It uses the old public Android GPS
 * HAL interface (hw_module_t "HMI", gps_device_t, GpsInterface,
 * GpsCallbacks): starts navigation, answers the engine's time requests
 * with the phone's clock, and prints what comes back.
 *
 * Positions are private. By default stdout never shows them: fixes are
 * printed with their accuracy and satellite counts only, NMEA sentences
 * (with -n) with the position fields of GGA/RMC/GLL/GNS blanked to "x".
 * --show-position prints them as they are (only when the person asks).
 * -p FILE appends every fix in full to FILE (created 0600) on the phone,
 * for the person to look at there. --nmea-out PATH writes every sentence,
 * whole, to PATH, a FIFO whose reader is already there (a13-location, for
 * GeoClue): nothing of it goes to stdout or a log, and a sentence that does
 * not fit (the reader is slow or gone) is dropped, never waited for.
 *
 *   a13-gnss-client [-t SECONDS] [-i INTERVAL_MS] [-n] [-p FILE]
 *                   [--nmea-out FIFO] [--cold] [--no-time] [--show-position]
 *     -t   run this long, then stop (default 120 s, 0 = until a signal);
 *          SIGINT/SIGTERM stop too
 *     -i   fix interval asked for (default 1000 ms)
 *     -n   print the NMEA sentences (redacted as above)
 *     --cold      delete the engine's aiding data first (a cold start)
 *     --no-time   do not answer the engine's time requests
 *   Exit status: 0 a fix came, 2 none came, 1 the HAL failed.
 *
 * The layouts below are the HAL's as its code uses them (read from the
 * binary): GpsCallbacks is 56 bytes, AOSP's twelve members and two more of
 * MediaTek's (the engine's name; a network-location request); a location
 * is AOSP's GpsLocation (56 bytes) and four accuracies after it; satellite
 * reports are 8 + 40 bytes per satellite. Our own code; built by build.sh.
 */
#include "bionic.h"

/* ---- the HAL's interface ---- */

struct hw_module;
struct hw_module_methods {
	int (*open)(const struct hw_module *, const char *id, void **dev);
};
struct hw_module {
	uint32_t tag;
	uint16_t module_api_version, hal_api_version;
	const char *id, *name, *author;
	struct hw_module_methods *methods;
	void *dso;
	uint32_t reserved[25];
};
struct gps_device {			/* hw_device_t (64 bytes), then: */
	uint32_t tag, version;
	struct hw_module *module;
	uint32_t reserved[12];
	int (*close)(void *);
	const struct gps_interface *(*get_gps_interface)(struct gps_device *);
};

struct gps_location {			/* GpsLocation + MediaTek's extras */
	uint32_t size;
	uint16_t flags;
	double latitude, longitude, altitude;
	float speed, bearing, accuracy;
	int64_t timestamp;
	float h_accuracy, v_accuracy, speed_accuracy, bearing_accuracy;
};
#define LOC_LATLON	0x01
#define LOC_ALTITUDE	0x02
#define LOC_SPEED	0x04
#define LOC_BEARING	0x08
#define LOC_ACCURACY	0x10
#define LOC_V_ACCURACY	0x20

struct gps_status { uint32_t size; uint16_t status; };
struct gnss_system_info { uint32_t size; uint16_t year_of_hw; };

struct gnss_sv {			/* 40 bytes each in the HAL's report */
	uint32_t size;
	int16_t svid;
	uint8_t constellation;
	float c_n0_dbhz, elevation, azimuth;
	uint8_t flags;
	uint8_t rest[19];
};
struct gnss_sv_status {
	uint32_t size;
	int32_t num_svs;
	struct gnss_sv sv[];
};
#define SV_USED_IN_FIX	0x04

struct gps_callbacks {
	uint32_t size;
	void (*location)(struct gps_location *);
	void (*status)(struct gps_status *);
	void (*sv_status)(void *);
	void (*nmea)(int64_t timestamp, const char *nmea, int length);
	void (*set_capabilities)(uint32_t);
	void (*acquire_wakelock)(void);
	void (*release_wakelock)(void);
	pthread_t (*create_thread)(const char *name, void (*start)(void *), void *arg);
	void (*request_utc_time)(void);
	void (*set_system_info)(const struct gnss_system_info *);
	void (*gnss_sv_status)(struct gnss_sv_status *);
	void (*gnss_name)(const char *name, int length);		/* MediaTek */
	void (*request_nlp)(int independent, int emergency);	/* MediaTek */
};

struct gps_interface {
	uint32_t size;
	int (*init)(struct gps_callbacks *);
	int (*start)(void);
	int (*stop)(void);
	void (*cleanup)(void);
	int (*inject_time)(int64_t time_ms, int64_t time_reference_ms, int uncertainty_ms);
	int (*inject_location)(double latitude, double longitude, float accuracy);
	void (*delete_aiding_data)(uint16_t flags);
	int (*set_position_mode)(uint32_t mode, uint32_t recurrence, uint32_t min_interval_ms,
				 uint32_t preferred_accuracy_m, uint32_t preferred_time_ms,
				 int low_power);
	const void *(*get_extension)(const char *name);
};
#define MODE_STANDALONE		0
#define RECURRENCE_PERIODIC	0
#define DELETE_ALL		0xffff

/* ---- state ---- */

static volatile int stop_now, time_wanted, engine_on;
static volatile int fixes, wakelocks;
static int show_position, show_nmea, private_fd = -1, nmea_fd = -1;
static unsigned nmea_dropped;
static struct timespec t_start;
static long first_fix_ms = -1;
static unsigned nmea_count;
static long last_sv_print = -100000, last_fix_print = -100000;
static pthread_mutex_t out_lock = PTHREAD_MUTEX_INITIALIZER;

static long since_start_ms(void)
{
	struct timespec t;
	clock_gettime(CLOCK_MONOTONIC, &t);
	return (t.tv_sec - t_start.tv_sec) * 1000 + (t.tv_nsec - t_start.tv_nsec) / 1000000;
}

static void out(const char *fmt, ...)
{
	char m[600];
	long ms = since_start_ms();
	int n = snprintf(m, sizeof m, "%4ld.%ld ", ms / 1000, (ms % 1000) / 100);
	va_list a;
	va_start(a, fmt);
	vsnprintf(m + n, sizeof m - n - 1, fmt, a);
	va_end(a);
	n = strlen(m);
	if (n && m[n - 1] != '\n')
		m[n++] = '\n';
	pthread_mutex_lock(&out_lock);
	write(1, m, n);
	pthread_mutex_unlock(&out_lock);
}

static long long ms_of(int clock)
{
	struct timespec t;
	clock_gettime(clock, &t);
	return (long long)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

/* ---- callbacks (the HAL's worker thread) ---- */

static void on_location(struct gps_location *l)
{
	long ms = since_start_ms();
	fixes++;
	if (first_fix_ms < 0) {
		first_fix_ms = ms;
		out("FIRST FIX after %ld.%ld s", ms / 1000, (ms % 1000) / 100);
	}
	if (private_fd >= 0) {
		char m[200];
		int n = snprintf(m, sizeof m, "%lld %.7f %.7f alt %.1f acc %.1f flags 0x%x\n",
				 (long long)l->timestamp, l->latitude, l->longitude, l->altitude,
				 (double)l->accuracy, l->flags);
		write(private_fd, m, n);
	}
	if (ms - last_fix_print < 5000 && fixes > 1)
		return;
	last_fix_print = ms;
	char acc[32] = "?", vacc[32] = "", spd[32] = "";
	if (l->flags & LOC_ACCURACY)
		snprintf(acc, sizeof acc, "%.1f m", (double)l->accuracy);
	if (l->flags & LOC_V_ACCURACY)
		snprintf(vacc, sizeof vacc, ", vertical %.1f m", (double)l->v_accuracy);
	if (l->flags & LOC_SPEED)
		snprintf(spd, sizeof spd, ", speed %.1f m/s", (double)l->speed);
	if (show_position)
		out("fix %d: %.7f %.7f alt %.1f, accuracy %s%s%s", fixes, l->latitude,
		    l->longitude, l->altitude, acc, vacc, spd);
	else
		out("fix %d: position hidden, accuracy %s%s%s%s", fixes, acc, vacc, spd,
		    l->flags & LOC_ALTITUDE ? ", has altitude" : "");
}

static void on_status(struct gps_status *s)
{
	static const char *names[] = { "none", "session begin", "session end", "engine on",
				       "engine off" };
	engine_on = s->status == 1 || s->status == 3 ? 1 : s->status == 4 ? 0 : engine_on;
	out("status: %s", s->status < 5 ? names[s->status] : "?");
}

static void on_legacy_sv(void *p) { (void)p; }

static const char *constellation(int c)
{
	static const char *n[] = { "?", "GPS", "SBAS", "GLO", "QZSS", "BDS", "GAL", "IRNSS" };
	return c >= 0 && c < 8 ? n[c] : "?";
}

static void on_gnss_sv(struct gnss_sv_status *s)
{
	long ms = since_start_ms();
	if (ms - last_sv_print < 5000)
		return;
	last_sv_print = ms;
	int per[8] = { 0 }, used = 0, n = s->num_svs;
	float best = 0;
	if (n > 195)
		n = 195;
	for (int i = 0; i < n; i++) {
		const struct gnss_sv *v = &s->sv[i];
		if (v->constellation < 8)
			per[v->constellation]++;
		if (v->flags & SV_USED_IN_FIX)
			used++;
		if (v->c_n0_dbhz > best)
			best = v->c_n0_dbhz;
	}
	char m[160] = "";
	int k = 0;
	for (int c = 1; c < 8; c++)
		if (per[c])
			k += snprintf(m + k, sizeof m - k, " %s %d", constellation(c), per[c]);
	out("satellites: %d in view (%s ), %d used, best C/N0 %.0f dB-Hz", n, k ? m : " none",
	    used, (double)best);
}

/* blank the position (and altitude) fields of the sentences that carry one */
static void redact(char *s)
{
	const char *type = s[0] == '$' && strlen(s) > 6 ? s + 3 : "";
	int lat = -1, alt = -1;
	if (!strncmp(type, "GGA", 3) || !strncmp(type, "GNS", 3))
		lat = 2, alt = 9;
	else if (!strncmp(type, "RMC", 3))
		lat = 3;
	else if (!strncmp(type, "GLL", 3))
		lat = 1;
	if (lat < 0)
		return;
	int field = 0;
	for (char *p = s; *p && *p != '*'; p++) {
		if (*p == ',') {
			field++;
			continue;
		}
		if ((field >= lat && field <= lat + 3) || field == alt)
			if ((*p >= '0' && *p <= '9') || *p == '.')
				*p = 'x';
	}
	char *star = s;
	while (*star && *star != '*')
		star++;
	if (*star && star[1] && star[2]) {
		star[1] = '-';
		star[2] = '-';
	}
}

static void on_nmea(int64_t ts, const char *nmea, int length)
{
	(void)ts;
	nmea_count++;
	if (!show_nmea && nmea_fd < 0)
		return;
	char s[256];
	int n = length > 0 ? (length < 253 ? length : 253) : 0;
	memcpy(s, nmea, n);
	s[n] = 0;
	while (n && (s[n - 1] == '\n' || s[n - 1] == '\r' || s[n - 1] == 0))
		s[--n] = 0;
	if (nmea_fd >= 0 && n) {
		/* one write per sentence: a FIFO keeps writes up to PIPE_BUF whole */
		s[n] = '\r';
		s[n + 1] = '\n';
		if (write(nmea_fd, s, n + 2) != n + 2)
			nmea_dropped++;
		s[n] = 0;
	}
	if (!show_nmea)
		return;
	if (!show_position)
		redact(s);
	out("nmea %s", s);
}

static void on_capabilities(uint32_t c) { out("capabilities: 0x%x", c); }
static void on_acquire_wakelock(void) { wakelocks++; }
static void on_release_wakelock(void) { }
static void on_request_utc_time(void) { time_wanted = 1; }
static void on_system_info(const struct gnss_system_info *i)
{
	out("hardware year: %u", i ? i->year_of_hw : 0);
}
static void on_name(const char *name, int length)
{
	out("engine: %.*s", length > 0 && length < 200 ? length : 0, name);
}
static void on_request_nlp(int independent, int emergency)
{
	out("engine asks for a network location (%d, %d): none here", independent, emergency);
}

struct start { void (*fn)(void *); void *arg; };
static void *trampoline(void *p)
{
	struct start s = *(struct start *)p;
	s.fn(s.arg);
	return 0;
}

static pthread_t create_thread(const char *name, void (*fn)(void *), void *arg)
{
	static struct start starts[16];
	static int n;
	pthread_t t = 0;
	if (n >= 16) {
		out("the HAL wants a thread too many (%s)", name);
		return 0;
	}
	starts[n].fn = fn;
	starts[n].arg = arg;
	int r = pthread_create(&t, 0, trampoline, &starts[n++]);
	out("HAL thread %s: %s", name ? name : "?", r ? strerror(r) : "started");
	return r ? 0 : t;
}

static struct gps_callbacks callbacks = {
	sizeof(struct gps_callbacks), on_location, on_status, on_legacy_sv, on_nmea,
	on_capabilities, on_acquire_wakelock, on_release_wakelock, create_thread,
	on_request_utc_time, on_system_info, on_gnss_sv, on_name, on_request_nlp,
};

_Static_assert(sizeof(struct gps_callbacks) == 0x38, "the HAL checks for 56 bytes");
_Static_assert(sizeof(struct gps_location) == 72, "GpsLocation + 4 floats");
_Static_assert(sizeof(struct gnss_sv) == 40, "the HAL's satellite entry");
_Static_assert(__builtin_offsetof(struct gps_location, timestamp) == 48, "AOSP layout");

/* ---- main ---- */

static void on_signal(int s) { (void)s; stop_now = 1; }

static void inject_time(const struct gps_interface *gps)
{
	long long now = ms_of(CLOCK_REALTIME), ref = ms_of(CLOCK_BOOTTIME);
	int r = gps->inject_time(now, ref, 1000);
	out("time given to the engine (the phone's clock, +-1 s): %d", r);
}

int main(int argc, char **argv)
{
	int secs = 120, interval = 1000, cold = 0, give_time = 1;
	const char *private_path = 0, *nmea_path = 0;
	for (int i = 1; i < argc; i++) {
		const char *a = argv[i];
		if (!strcmp(a, "-t") && i + 1 < argc)
			secs = atoi(argv[++i]);
		else if (!strcmp(a, "-i") && i + 1 < argc)
			interval = atoi(argv[++i]);
		else if (!strcmp(a, "-p") && i + 1 < argc)
			private_path = argv[++i];
		else if (!strcmp(a, "--nmea-out") && i + 1 < argc)
			nmea_path = argv[++i];
		else if (!strcmp(a, "-n"))
			show_nmea = 1;
		else if (!strcmp(a, "--cold"))
			cold = 1;
		else if (!strcmp(a, "--no-time"))
			give_time = 0;
		else if (!strcmp(a, "--show-position"))
			show_position = 1;
		else {
			const char u[] = "usage: a13-gnss-client [-t SECONDS] [-i INTERVAL_MS] [-n] "
					 "[-p FILE] [--nmea-out FIFO] [--cold] [--no-time] [--show-position]\n";
			write(2, u, sizeof u - 1);
			return 1;
		}
	}
	clock_gettime(CLOCK_MONOTONIC, &t_start);
	signal(SIGINT, on_signal);
	signal(SIGTERM, on_signal);
	signal(SIGPIPE, SIG_IGN);
	if (private_path) {
		private_fd = open(private_path, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0600);
		if (private_fd < 0)
			out("%s: %s (fixes not kept)", private_path, strerror(errno));
	}
	if (nmea_path) {
		/* non-blocking: fails at once without a reader, never stalls the HAL */
		nmea_fd = open(nmea_path, O_WRONLY | O_NONBLOCK | O_CLOEXEC);
		if (nmea_fd < 0) {
			out("%s: %s", nmea_path, strerror(errno));
			return 1;
		}
		out("NMEA to %s", nmea_path);
	}

	const char *so = "/vendor/lib/hw/gps.default.so";
	void *h = dlopen(so, RTLD_NOW);
	if (!h) {
		out("dlopen %s: %s", so, dlerror());
		return 1;
	}
	struct hw_module *mod = dlsym(h, "HMI");
	if (!mod || mod->tag != 0x48574d54 || strcmp(mod->id, "gps")) {
		out("%s: no GPS hw_module_t", so);
		return 1;
	}
	out("HAL: %s (%s), module API %u.%u", mod->name, mod->author,
	    mod->module_api_version >> 8, mod->module_api_version & 0xff);
	struct gps_device *dev = 0;
	int r = mod->methods->open(mod, "gps", (void **)&dev);
	if (r || !dev) {
		out("open: %d", r);
		return 1;
	}
	const struct gps_interface *gps = dev->get_gps_interface(dev);
	if (!gps || gps->size < 40) {
		out("no GpsInterface");
		return 1;
	}
	out("GpsInterface: %u bytes", gps->size);
	r = gps->init(&callbacks);
	out("init: %d", r);
	if (r)
		return 1;
	if (cold) {
		gps->delete_aiding_data(DELETE_ALL);
		out("aiding data deleted (cold start)");
	}
	r = gps->set_position_mode(MODE_STANDALONE, RECURRENCE_PERIODIC, interval, 0, 0, 0);
	out("position mode: standalone, every %d ms: %d", interval, r);
	if (give_time)
		inject_time(gps);
	r = gps->start();
	out("start: %d", r);

	long end = (long)secs * 1000, last_nmea_note = 0;
	unsigned last_nmea = 0;
	while (!stop_now && (secs <= 0 || since_start_ms() < end)) {
		usleep(200000);
		if (time_wanted) {
			time_wanted = 0;
			if (give_time)
				inject_time(gps);
			else
				out("the engine asks for the time (not given: --no-time)");
		}
		long ms = since_start_ms();
		if (ms - last_nmea_note >= 10000) {
			last_nmea_note = ms;
			if (!show_nmea)
				out("nmea: %u sentences in 10 s, %d fixes so far", nmea_count - last_nmea,
				    fixes);
			last_nmea = nmea_count;
		}
	}
	out("stopping%s", stop_now ? " (signal)" : "");
	r = gps->stop();
	out("stop: %d", r);
	for (int i = 0; i < 30 && engine_on; i++)
		usleep(100000);
	gps->cleanup();
	usleep(300000);
	if (nmea_fd >= 0)
		out("NMEA out: %u sentences dropped", nmea_dropped);
	if (first_fix_ms >= 0)
		out("summary: first fix after %ld.%ld s, %d fixes, %u NMEA sentences, %d wake lock requests",
		    first_fix_ms / 1000, (first_fix_ms % 1000) / 100, fixes, nmea_count, wakelocks);
	else
		out("summary: no fix in %ld s, %u NMEA sentences, %d wake lock requests", since_start_ms() / 1000,
		    nmea_count, wakelocks);
	if (private_fd >= 0) {
		fsync(private_fd);
		close(private_fd);
	}
	_exit(first_fix_ms >= 0 ? 0 : 2);
}

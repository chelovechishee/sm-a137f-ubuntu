// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * a13-gnssd: the phone's own GNSS host for GeoClue, a drop-in for
 * a13-location (image/overlay/usr/sbin/a13-location).
 *
 * systemd holds /run/a13-location/nmea.sock (a13-location.socket, group
 * geoclue, 0660) and starts us at the first connection. While a client is
 * connected a session runs: /dev/stpgps open (GNSS power on), the DSP
 * booted with the image read from /vendor, NMEA (GGA, RMC, GSA, GSV) to
 * every client. A session ends (stop command, then close: power off):
 *   - LINGER s after the last client went; the daemon then exits;
 *   - after SCREEN_OFF_GRACE s of screen off (on again with the screen);
 *   - after SEARCH_LIMIT s without a fix, for PAUSE s;
 *   - by itself (a device reset: EIO / status 889, a failed boot): again
 *     after RETRY s, doubling up to RETRY_MAX (a reset after a long
 *     session: after 2 s, e.g. when the phone wakes from suspend).
 * Settings: the environment, as /etc/default/a13-location (and
 * /etc/default/a13-gnssd) give it through the unit: A13_LOCATION_LINGER,
 * _SCREEN_OFF_GRACE, _SEARCH_LIMIT, _PAUSE, _RETRY, _RETRY_MAX,
 * _SCREEN_GLOB; and A13_GNSSD_DEVICE, _TEMPLATE, _STATE, _TRACE, _LIB,
 * _LIB_SHA256, _REGION, _REGION_SHA256, _DEOBFUSCATE, _ACK_WAIT_MS,
 * _BOOT_BUDGET_MS, _SYNC_PAUSE_MS, _SIM_LLH (degrees,degrees,m), _SIM_NOISE,
 * _FAKE_COCLOCK (what a test device answers for ioctl 11).
 * The template (A13_GNSSD_TEMPLATE) needs its side file TEMPLATE.meta:
 * "region_sha256 HEX" and "coclock N" as recorded (SPEC v1.1 A13, A14).
 *
 * Privacy: positions go only to the clients and the 0600 state file; the
 * log has state changes, fix yes/no, the satellite count, TTFF, errors.
 *
 *   a13-gnssd [--socket PATH] [--device PATH] [--trace FILE] [--synthetic]
 *             [--verbose]
 *   a13-gnssd --check [--device PATH]    hashes, template, open/boot/close
 *
 * Clean-room: written from SPEC.md (v1.1) and WRITER-BRIEF.md, and our own
 * a13-location's contract; no vendor code.
 */
#include <errno.h>
#include <fcntl.h>
#include <glob.h>
#include <math.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#include "gnssd.h"
#include "nav.h"

#define MAX_CLIENTS 16

static volatile sig_atomic_t g_stop;

static struct {
	double linger, grace, search_limit, pause, retry0, retry_max;
	const char *screen_glob, *device, *tmpl, *state, *trace;
	int deobf, synthetic;
	struct boot_cfg boot;
} C;

static struct {
	int ready;
	struct dsp_image im;
	struct slot slots[MAX_SLOTS];
	int nslots;
	uint8_t bootinfo[BOOTINFO_LEN];
	struct bootinfo_meta meta;
} IMG;

static struct trace g_trace = { -1 };
static struct nav g_nav;

struct session {
	int on;
	struct dev dev;
	struct fdec dec;
	struct link link;
	double started, first_fix, next_epoch;
	int had_fix;
	/* --synthetic */
	struct sim sim;
	struct gtime sim_t0;
	int sim_nav_sent;
};
static struct session S;

static void on_signal(int sig)
{
	(void)sig;
	g_stop = 1;
}

static void settings(void)
{
	C.linger = env_num("A13_LOCATION_LINGER", 15);
	C.grace = env_num("A13_LOCATION_SCREEN_OFF_GRACE", 60);
	C.search_limit = env_num("A13_LOCATION_SEARCH_LIMIT", 900);
	C.pause = env_num("A13_LOCATION_PAUSE", 600);
	C.retry0 = env_num("A13_LOCATION_RETRY", 30);
	C.retry_max = env_num("A13_LOCATION_RETRY_MAX", 300);
	C.screen_glob = env_str("A13_LOCATION_SCREEN_GLOB", "/sys/class/drm/card*-*/dpms");
	C.device = env_str("A13_GNSSD_DEVICE", "/dev/stpgps");
	C.tmpl = env_str("A13_GNSSD_TEMPLATE", "/var/lib/a13-gnss/bootinfo");
	C.state = env_str("A13_GNSSD_STATE", "/var/lib/a13-gnss/state");
	C.trace = env_str("A13_GNSSD_TRACE", NULL);
	C.deobf = (int)env_num("A13_GNSSD_DEOBFUSCATE", 1);
	C.boot.ack_wait_ms = (int)env_num("A13_GNSSD_ACK_WAIT_MS", 200);
	C.boot.retries = 5;
	C.boot.syncs = 3;
	C.boot.sync_pause_ms = (int)env_num("A13_GNSSD_SYNC_PAUSE_MS", 500);
	C.boot.total_ms = (int)env_num("A13_GNSSD_BOOT_BUDGET_MS", 15000);
}

static int screen_on(void)
{
	glob_t g;
	size_t i;
	int any = 0, on = 0;

	if (glob(C.screen_glob, 0, NULL, &g))
		return 1;
	for (i = 0; i < g.gl_pathc; i++) {
		char buf[32] = "";
		int fd = open(g.gl_pathv[i], O_RDONLY | O_CLOEXEC);

		if (fd < 0)
			continue;
		if (read(fd, buf, sizeof(buf) - 1) > 0) {
			any = 1;
			if (!strncmp(buf, "On", 2))
				on = 1;
		}
		close(fd);
	}
	globfree(&g);
	return !any || on;
}

/* The image, its slots and the boot-info, once per daemon run. */
static int prepare_image(char *err, size_t errlen)
{
	struct image_cfg ic;
	uint8_t tmpl[BOOTINFO_LEN];

	if (IMG.ready)
		return 0;
	if (image_cfg_env(&ic, err, errlen) || image_load(&ic, &IMG.im, err, errlen))
		return -1;
	IMG.nslots = boot_slots(IMG.im.buf + IMG_HDR, IMG.im.len - IMG_HDR, IMG.slots, MAX_SLOTS);
	if (IMG.nslots <= 0) {
		snprintf(err, errlen, "the image does not split into slots");
		goto fail;
	}
	if (bootinfo_template_load(C.tmpl, tmpl, &IMG.meta, err, errlen))
		goto fail;
	if (memcmp(IMG.meta.region_sha, IMG.im.sha, 32)) {
		snprintf(err, errlen, "refused: the boot-info template was recorded with another "
			 "image (%s.meta region_sha256)", C.tmpl);
		goto fail;
	}
	bootinfo_build(tmpl, &IMG.im, IMG.nslots, IMG.bootinfo);
	if (memcmp(tmpl, IMG.bootinfo, BOOTINFO_LEN)) {
		int i;

		for (i = 0; i < BOOTINFO_LEN && tmpl[i] == IMG.bootinfo[i]; i++)
			;
		snprintf(err, errlen, "refused: the boot-info template differs from this image's "
			 "fields at byte %d (a template for another libmnl?)", i);
		goto fail;
	}
	IMG.ready = 1;
	return 0;
fail:
	image_free(&IMG.im);
	return -1;
}

static void runtime_frame(void *ctx, const struct frame *f)
{
	(void)ctx;
	meas_on_runtime_frame(&g_nav, f);
}

static void log_types(const struct link *l)
{
	char buf[400];
	int t, k = 0;

	for (t = 0; t < 256 && k < (int)sizeof(buf) - 16; t++)
		if (l->rx_types[t])
			k += snprintf(buf + k, sizeof(buf) - (size_t)k, " %02x:%llu", t,
				      (unsigned long long)l->rx_types[t]);
	buf[k] = 0;
	logmsg("frames from the DSP by type:%s", k ? buf : " none");
	if (S.dec.s.bad_sum || S.dec.s.bad_len || S.dec.s.bad_esc || S.dec.s.resync || S.dec.s.bad_id)
		logmsg("codec: %llu bad checksums, %llu bad lengths, %llu bad escapes, "
		       "%llu resyncs, %llu decode errors (ID not 0xFE..), %llu junk bytes",
		       (unsigned long long)S.dec.s.bad_sum, (unsigned long long)S.dec.s.bad_len,
		       (unsigned long long)S.dec.s.bad_esc, (unsigned long long)S.dec.s.resync,
		       (unsigned long long)S.dec.s.bad_id, (unsigned long long)S.dec.s.junk);
}

static int session_start(void)
{
	char err[300];

	if (prepare_image(err, sizeof(err))) {
		logmsg("%s", err);
		return -1;
	}
	memset(&S.dev, 0, sizeof(S.dev));
	if (dev_open(&S.dev, C.device, &g_trace)) {
		logmsg("cannot open %s: %s", C.device, strerror(errno));
		return -1;
	}
	{
		int cc = dev_coclock(&S.dev);

		if (cc != IMG.meta.coclock) {   /* A14 */
			logmsg("refused: co-clock flag %d, the template was recorded with %d", cc,
			       IMG.meta.coclock);
			dev_close(&S.dev);
			return -1;
		}
		dbg("co-clock flag: %d", cc);
	}
	fdec_init(&S.dec);
	link_init(&S.link, &g_trace, C.deobf);
	S.link.runtime = runtime_frame;
	if (dsp_boot(&S.dev, &S.dec, &S.link, &IMG.im, IMG.bootinfo, IMG.slots, IMG.nslots, &C.boot,
		     &g_stop)) {
		log_types(&S.link);
		dev_close(&S.dev);
		return -1;
	}
	ctl_start_tracking(&S.dev, &g_nav);
	S.on = 1;
	S.started = mono_s();
	S.first_fix = -1;
	S.had_fix = 0;
	S.next_epoch = S.started + 1.0;
	if (C.synthetic && !S.sim_t0.week) {
		double llh[3] = { 10.0, 20.0, 300.0 };
		const char *p = env_str("A13_GNSSD_SIM_LLH", NULL);

		if (p)
			sscanf(p, "%lf,%lf,%lf", &llh[0], &llh[1], &llh[2]);
		llh[0] *= M_PI / 180;
		llh[1] *= M_PI / 180;
		S.sim_t0 = unix2gps((double)time(NULL));
		sim_init(&S.sim, llh, S.sim_t0, 12345);
		S.sim.noise = env_num("A13_GNSSD_SIM_NOISE", 0);
	}
	S.sim_nav_sent = 0;
	return 0;
}

static void session_end(const char *why)
{
	if (!S.on)
		return;
	if (!S.dev.ended && dev_send_cmd(&S.dev, CMD_STOP) == 0) {
		/* A7: stop, then read for up to ~100 ms or until it goes quiet */
		uint64_t before = S.link.rx_frames, b0 = S.dev.rx;
		int64_t end = mono_ns() + 100000000LL;

		while (!S.dev.ended && mono_ns() < end) {
			uint64_t r = S.dev.rx;

			if (link_pump(&S.dev, &S.dec, &S.link, 20) < 0 || S.dev.rx == r)
				break;
		}
		logmsg("after the stop command: %llu frames, %llu bytes",
		       (unsigned long long)(S.link.rx_frames - before),
		       (unsigned long long)(S.dev.rx - b0));
	}
	log_types(&S.link);
	dev_close(&S.dev);
	S.on = 0;
	logmsg("GNSS off: %s (fix: %s)", why, S.had_fix ? "yes" : "no");
	if ((g_nav.have_pos || g_nav.ns.iono.valid || g_nav.ns.last_week > 0) &&
	    state_save(&g_nav, C.state))
		logmsg("cannot save the state file: %s", strerror(errno));
}

/* --synthetic: the simulator stands in for the (phase 2) measurement layer:
 * subframes through the LNAV decoder, then 1 Hz observations to the PVT. */
static int synthetic_epoch(struct fix *fx)
{
	struct gtime t = gt_add(S.sim_t0, mono_s() - S.started), trx;
	struct obs o[MAX_OBS];
	int n, prn, j;

	if (!S.sim_nav_sent) {
		uint32_t raw[3][10], d[10], r4[10];

		for (prn = 1; prn <= MAX_PRN; prn++) {
			if (!S.sim.eph[prn].valid)
				continue;
			sim_subframes(&S.sim, prn, (uint32_t)(t.tow / 6) + 1, raw);
			for (j = 0; j < 3; j++)
				if (lnav_subframe_data(raw[j], d) == 0)
					lnav_decode(&g_nav.ns, prn, d);
		}
		lnav_encode_iono(&S.sim.iono, &S.sim.utc, (uint32_t)(t.tow / 6) + 4, r4);
		if (lnav_subframe_data(r4, d) == 0)
			lnav_decode(&g_nav.ns, 1, d);
		S.sim_nav_sent = 1;
	}
	n = sim_epoch(&S.sim, t, o, MAX_OBS, &trx);
	return nav_epoch(&g_nav, trx, o, n, fx);
}

static void send_all(int *clients, int *nc, const char *line, double *gone)
{
	int i;

	for (i = 0; i < *nc; i++) {
		ssize_t k = send(clients[i], line, strlen(line), MSG_DONTWAIT | MSG_NOSIGNAL);

		if (k < 0 && errno != EAGAIN && errno != EWOULDBLOCK) {
			close(clients[i]);
			clients[i--] = clients[--*nc];
			*gone = mono_s();
			logmsg("a client went (%d left)", *nc);
		}
		/* EAGAIN: the client is behind; this sentence is dropped */
	}
}

static void epoch_out(const struct fix *fx, int *clients, int *nc, double *gone)
{
	char lines[16][NMEA_MAX + 3];
	int i, n = nmea_epoch(fx, g_nav.ns.utc.dtls ? g_nav.ns.utc.dtls : 18, lines, 16);

	for (i = 0; i < n; i++)
		send_all(clients, nc, lines[i], gone);
	if (fx->valid && !S.had_fix) {
		S.had_fix = 1;
		if (S.first_fix < 0) {
			S.first_fix = mono_s();
			logmsg("first fix after %.0f s (%d satellites)", S.first_fix - S.started,
			       fx->nused);
		} else {
			logmsg("fix again (%d satellites)", fx->nused);
		}
	} else if (!fx->valid && S.had_fix) {
		S.had_fix = 0;
		logmsg("fix lost");
	}
}

static int listener_fd(const char *path)
{
	const char *pid = getenv("LISTEN_PID"), *fds = getenv("LISTEN_FDS");
	struct sockaddr_un a = { .sun_family = AF_UNIX };
	int fd;

	if (!path) {
		if (pid && fds && atoi(pid) == getpid() && !strcmp(fds, "1"))
			return 3;
		logmsg("start it through a13-location.socket (or --socket PATH)");
		return -1;
	}
	if (strlen(path) >= sizeof(a.sun_path))
		return -1;
	strcpy(a.sun_path, path);
	fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
	if (fd < 0)
		return -1;
	unlink(path);
	if (bind(fd, (struct sockaddr *)&a, sizeof(a)) || listen(fd, 8)) {
		close(fd);
		return -1;
	}
	return fd;
}

static int run_daemon(const char *sock_path)
{
	int lfd = listener_fd(sock_path), clients[MAX_CLIENTS], nc = 0, i;
	double gone = mono_s(), dark_since = -1, hold_until = 0, retry = C.retry0;

	if (lfd < 0)
		return 1;
	fcntl(lfd, F_SETFL, fcntl(lfd, F_GETFL) | O_NONBLOCK);
	if (state_load(&g_nav, C.state, unix2gps((double)time(NULL))) >= 0)
		logmsg("state file read (warm start data)");
	while (!g_stop) {
		double now = mono_s();
		int dark;
		struct pollfd pf[MAX_CLIENTS + 2];
		int np = 0, timeout, devi;

		if (screen_on())
			dark_since = -1;
		else if (dark_since < 0)
			dark_since = now;
		dark = dark_since >= 0 && now - dark_since >= C.grace;

		if (S.on && S.dev.ended) {
			double ran = now - S.started;
			int reset = S.dev.reset || ran >= 60;

			session_end(S.dev.reset ? "the device was reset" : "the device ended");
			hold_until = now + (reset ? 2.0 : retry);
			if (!reset)
				retry = fmin(retry * 2, C.retry_max);
			logmsg("again in %.0f s if still asked", hold_until - now);
		}
		if (S.on && S.first_fix < 0 && now - S.started >= C.search_limit) {
			char why[80];

			snprintf(why, sizeof(why), "no fix in %.0f s, a pause of %.0f s",
				 C.search_limit, C.pause);
			session_end(why);
			hold_until = now + C.pause;
		}
		if (S.on && dark)
			session_end("the screen is off");
		if (S.on && !nc && now - gone >= C.linger)
			session_end("no app asks");
		if (!S.on && nc && !dark && now >= hold_until && !g_stop) {
			if (session_start() == 0) {
				logmsg("GNSS on for %d client(s)", nc);
			} else {
				hold_until = mono_s() + retry;
				logmsg("the session did not start: again in %.0f s", retry);
				retry = fmin(retry * 2, C.retry_max);
			}
			continue;
		}
		if (S.on && S.first_fix >= 0)
			retry = C.retry0;
		if (!S.on && !nc && now - gone >= C.linger)
			break;

		pf[np++] = (struct pollfd){ .fd = lfd, .events = POLLIN };
		for (i = 0; i < nc; i++)
			pf[np++] = (struct pollfd){ .fd = clients[i], .events = POLLIN };
		devi = np;
		if (S.on)
			pf[np++] = (struct pollfd){ .fd = S.dev.fd, .events = POLLIN };
		timeout = 1000;
		if (S.on && C.synthetic) {
			double w = S.next_epoch - now;

			timeout = w <= 0 ? 0 : (int)(w * 1000) + 1;
			if (timeout > 1000)
				timeout = 1000;
		}
		if (poll(pf, (nfds_t)np, timeout) < 0 && errno != EINTR)
			break;
		if (g_stop)
			break;
		/* clients: anything they send is ignored; EOF is their going */
		for (i = nc - 1; i >= 0; i--) {
			if (!(pf[1 + i].revents & (POLLIN | POLLHUP | POLLERR)))
				continue;
			{
				char buf[512];
				ssize_t k = recv(clients[i], buf, sizeof(buf), MSG_DONTWAIT);

				if (k > 0 || (k < 0 && errno == EAGAIN))
					continue;
				close(clients[i]);
				clients[i] = clients[--nc];
				gone = mono_s();
				logmsg("a client went (%d left)", nc);
			}
		}
		if (pf[0].revents & POLLIN) {
			int c = accept4(lfd, NULL, NULL, SOCK_CLOEXEC | SOCK_NONBLOCK);

			if (c >= 0 && nc < MAX_CLIENTS) {
				clients[nc++] = c;
				logmsg("a client connected (%d)", nc);
			} else if (c >= 0) {
				close(c);
			}
		}
		if (S.on && (pf[devi].revents & (POLLIN | POLLHUP | POLLERR)))
			link_pump(&S.dev, &S.dec, &S.link, 0);
		if (S.on && !S.dev.ended && C.synthetic && mono_s() >= S.next_epoch) {
			struct fix fx;

			synthetic_epoch(&fx);
			epoch_out(&fx, clients, &nc, &gone);
			S.next_epoch += 1.0;
			if (S.next_epoch < mono_s())
				S.next_epoch = mono_s() + 1.0;
		}
	}
	session_end(g_stop ? "stopping" : "no app asks");
	for (i = 0; i < nc; i++)
		close(clients[i]);
	if (sock_path)
		unlink(sock_path);
	logmsg("idle: exits (the socket starts it again at the next connection)");
	return 0;
}

/* --check: hashes, template, open, boot, a few seconds of listening, stop,
 * close. No position involved. Exit 0 when all of it worked. */
static int run_check(void)
{
	char err[300];
	double end;
	int listen_s = (int)env_num("A13_GNSSD_CHECK_LISTEN_S", 3);

	if (prepare_image(err, sizeof(err))) {
		logmsg("check: %s", err);
		return 1;
	}
	logmsg("check: image ok (%u words, load 0x%04x, exec 0x%04x), %d slots; template ok",
	       IMG.im.words, IMG.im.load, IMG.im.exec, IMG.nslots);
	if (session_start()) {
		logmsg("check: FAILED at open/boot");
		return 1;
	}
	logmsg("check: co-clock %d (as recorded); listening %d s", dev_coclock(&S.dev), listen_s);
	end = mono_s() + listen_s;
	while (!g_stop && !S.dev.ended && mono_s() < end)
		link_pump(&S.dev, &S.dec, &S.link, 100);
	logmsg("check: device status %d", dev_status(&S.dev));
	session_end("check done");
	logmsg("check: ok (opens %d, closes %d)", g_dev_opens, g_dev_closes);
	return g_dev_opens == g_dev_closes ? 0 : 1;
}

static void usage(void)
{
	fprintf(stderr, "usage: a13-gnssd [--socket PATH] [--device PATH] [--trace FILE] "
		"[--synthetic] [--verbose]\n       a13-gnssd --check [--device PATH] [--trace FILE]\n");
}

int main(int argc, char **argv)
{
	const char *sock = NULL;
	struct sigaction sa;
	int check = 0, i, rc;

	settings();
	for (i = 1; i < argc; i++) {
		if (!strcmp(argv[i], "--socket") && i + 1 < argc)
			sock = argv[++i];
		else if (!strcmp(argv[i], "--device") && i + 1 < argc)
			C.device = argv[++i];
		else if (!strcmp(argv[i], "--trace") && i + 1 < argc)
			C.trace = argv[++i];
		else if (!strcmp(argv[i], "--check"))
			check = 1;
		else if (!strcmp(argv[i], "--synthetic"))
			C.synthetic = 1;
		else if (!strcmp(argv[i], "--verbose"))
			g_verbose = 1;
		else if (!strcmp(argv[i], "--replay")) {
			logmsg("--replay: phase 2 (needs the spec v2 runtime layouts)");
			return 2;
		} else {
			usage();
			return 2;
		}
	}
	memset(&sa, 0, sizeof(sa));
	sa.sa_handler = on_signal;      /* no SA_RESTART: poll() returns EINTR */
	sigaction(SIGTERM, &sa, NULL);
	sigaction(SIGINT, &sa, NULL);
	sigaction(SIGHUP, &sa, NULL);
	signal(SIGPIPE, SIG_IGN);
	umask(077);
	nav_init(&g_nav);
	if (C.trace && trace_open(&g_trace, C.trace)) {
		logmsg("cannot open the trace %s: %s", C.trace, strerror(errno));
		return 1;
	}
	if (C.trace)
		logmsg("tracing every frame to %s", C.trace);
	rc = check ? run_check() : run_daemon(sock);
	trace_close(&g_trace);
	image_free(&IMG.im);
	return rc;
}

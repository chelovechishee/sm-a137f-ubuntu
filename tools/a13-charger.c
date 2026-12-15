// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * a13-charger: the charging screen of the initramfs.
 *
 * With the phone off, a charger makes the PMIC start it, and Samsung's LK
 * takes its power-off charging path: it boots our kernel with its boot mode
 * 8 (KERNEL_POWER_OFF_CHARGING_BOOT, androidboot.mode=charger). The kernel
 * logs that from LK's device tree (mtk-lk-devinfo: "LK: mode=8 ..."), and
 * boot/initramfs/init runs this instead of starting Ubuntu:
 *
 *   - a glass orb that fills with the charge, with a soft wave on top and
 *     bubbles while charging, the charge in per cent below it and a status
 *     line ("Charging", "Charged", ...); it pops in like jelly;
 *   - after ON_MS the backlight fades out and the panel goes off (DPMS);
 *     any key shows it again;
 *   - the power key held HOLD_MS: returns 0, and the init goes on booting
 *     Ubuntu (no restart: LK would only take the charging path again);
 *   - the charger unplugged (VBUS gone UNPLUG_MS): "Charger disconnected",
 *     then the phone powers off (the PMIC's power hold);
 *   - no display: returns 2 (the init boots Ubuntu, as before).
 *
 * The liquid keeps level with the real ground: the accelerometer (the
 * LIS2DS12, IIO "lis2ds12") gives gravity, and the surface turns square to
 * its part in the screen's plane, on a soft spring that overshoots a little
 * and sloshes; a shake whips the waves up, bubbles rise against gravity.
 * The area of the liquid in the orb stays the charge at any angle. Lying
 * flat (no gravity in the screen's plane), face up or down, the liquid keeps
 * its last direction; the text never turns. A thread reads the sensor (one
 * sysfs read costs ~40 ms on its bit-banged SPI), so a frame never waits:
 * fast while the screen is on, one x-y-z per ACC_SLOW_MS while it is off,
 * where a lift (gravity turning LIFT_G away from where it rested) shows
 * the screen as a key does; moving it keeps the screen on. No sensor within
 * ACC_WAIT_MS: the liquid stays level, as before.
 *
 * Charging itself is the kernel's (the SM5714 driver's temperature bands,
 * voltage guard and safety timer): this only reads power_supply. The
 * charge limit set in Ubuntu ("Preserve battery health") is the init's: it
 * writes the battery's thresholds from the root before or while this
 * starts; this shows the target from them ("Charging to 80 %"), and
 * held at the limit the orb is full and calm ("Charged to 80 %"). The CPU
 * stays awake (a suspend would stop the driver's polls) but idle: frames
 * only while the screen is on, poll() otherwise (and the reader's x-y-z
 * every ~0.5 s, most of it asleep in the driver's wait).
 *
 * The texts are English or Russian, the language of the phone's person:
 * no gettext here, so both are in this file (status_text, hint_text,
 * status_line). The init reads the language from the root while it reads
 * the charge limit (AccountsService's Language of the account, else
 * /etc/default/locale) and writes "ru" or "en" to /tmp/a13-charger-lang;
 * until that file is there (LANG_WAIT_MS at most) the screen speaks
 * English, the release's language, and a later "ru" cross-fades the status
 * in as a new status does.
 *
 * Static, for the initramfs: mainline/make-boot.sh builds it with the
 * glyphs of tools/a13-charger-font.c (a13-charger-glyphs.h).
 *
 * For the PC: A13CH_SIM=SCRIPT runs the same logic on a virtual clock with
 * a scripted battery and keys and writes frames as PNG (A13CH_PNG build,
 * -lz); its script's "at MS accel X Y Z" lines are gravity in g, as the
 * mount matrix gives it (upright 0 -1 0, left edge up 1 0 0, flat face up
 * 0 0 1), met by a virtual sensor at the real one's pace (no such lines: no
 * sensor); "at MS limit START END" (or "off") sets the thresholds, as the
 * init does, and from then on the status follows the capacity as the
 * driver's does. A13CH_ROOT=DIR reads power_supply and backlight (and
 * tmp/a13-charger-lang) below DIR. A13CH_LANG=ru|en sets the language
 * (the simulation has no init to write the file).
 * A13CH_DRYRUN=1 (a try on the phone from a text console, GDM stopped):
 * exits 5 instead of powering off.
 */
#define _GNU_SOURCE
#include <dirent.h>
#include <drm/drm.h>
#include <drm/drm_mode.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/input.h>
#include <linux/kd.h>
#include <linux/netlink.h>
#include <limits.h>
#include <math.h>
#include <poll.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/reboot.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>
#ifdef A13CH_PNG
#include <zlib.h>
#endif

#include "a13-charger-glyphs.h"

#define ON_MS		10000	/* the screen stays on this long after a key */
#define FADE_IN_MS	350
#define FADE_OUT_MS	900
#define HOLD_MS		1000	/* the power key held: boot */
#define UNPLUG_MS	1500	/* no VBUS this long: unplugged */
#define UNPLUG_SHOW_MS	2500	/* then the message this long, then off */
#define GRACE_MS	3000	/* no unplug before this, from the start */
#define REFRESH_ON_MS	2000	/* power_supply while the screen is on */
#define REFRESH_OFF_MS	5000	/* ... and while it is off (uevents too) */
#define FPS		30	/* while it moves; half when calm */
#define ACC_NAME	"lis2ds12"	/* the accelerometer, by its IIO name */
#define ACC_WAIT_MS	3000	/* it must appear by then, or: level liquid */
#define ACC_RATE	"200"	/* Hz: a one-shot read waits two periods */
#define ACC_AXIS_MS	40	/* a read's cost, for the simulation's sensor */
#define ACC_SLOW_MS	400	/* the screen off: an x-y-z after this pause */
#define LIFT_G		0.25f	/* gravity this far from its rest: a lift */
#define FLAT_G		0.10f	/* less in the screen's plane: lying flat */
#define SHAKE_G		0.30f	/* a jump this big between two samples */

/* ---- clock and log -------------------------------------------------- */

static int sim;			/* the PC's simulation */
static long long sim_now;
static long long t_start;
static int kmsg = -1;

static long long now_ms(void)
{
	struct timespec ts;

	if (sim)
		return sim_now;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	return ts.tv_sec * 1000LL + ts.tv_nsec / 1000000;
}

static void logm(const char *fmt, ...)
{
	char s[256];
	int n;
	va_list ap;

	n = snprintf(s, sizeof(s), "a13-charger: ");
	va_start(ap, fmt);
	n += vsnprintf(s + n, sizeof(s) - n, fmt, ap);
	va_end(ap);
	if (n >= (int)sizeof(s))
		n = sizeof(s) - 1;
	if (sim) {
		printf("%6lld ms  %s\n", sim_now, s + 13);
		return;
	}
	if (kmsg >= 0 && write(kmsg, s, n) < 0)
		kmsg = -1;
}

static int read_file(const char *path, char *s, int len)
{
	int fd = open(path, O_RDONLY | O_CLOEXEC), n;

	if (fd < 0)
		return -1;
	n = read(fd, s, len - 1);
	close(fd);
	if (n < 0)
		return -1;
	while (n > 0 && (s[n - 1] == '\n' || s[n - 1] == ' '))
		n--;
	s[n] = 0;
	return n;
}

static void write_file(const char *path, const char *s)
{
	int fd = open(path, O_WRONLY | O_TRUNC | O_CLOEXEC);

	if (fd < 0)
		return;
	if (write(fd, s, strlen(s)) < 0)
		logm("cannot write %s: %d", path, errno);
	close(fd);
}

/* ---- the battery ------------------------------------------------------ */

enum { ST_UNKNOWN, ST_CHARGING, ST_FULL, ST_NOT_CHARGING, ST_DISCHARGING };
enum { H_GOOD, H_HOT, H_COLD };

struct batt {
	int cap;	/* per cent, -1 unknown */
	int status;
	int health;
	int online;	/* VBUS, -1 unknown */
	int temp;	/* 0.1 C, INT_MIN unknown */
	int lim;	/* the charge limit's end threshold (50..99), 0 none */
	int lim_from;	/* charging again below this */
};

static const char *root = "";
static char bat_dir[512], chg_dir[512];
static struct batt sim_batt = { 57, ST_CHARGING, H_GOOD, 1, 300, 0, 0 };

/* sm5714-battery and sm5714-charger, or the first battery and charger */
static void find_supplies(void)
{
	char d[256], p[512], s[32];
	DIR *dir;
	struct dirent *e;

	snprintf(d, sizeof(d), "%s/sys/class/power_supply", root);
	snprintf(p, sizeof(p), "%s/sm5714-battery", d);
	if (!access(p, F_OK))
		snprintf(bat_dir, sizeof(bat_dir), "%s", p);
	snprintf(p, sizeof(p), "%s/sm5714-charger", d);
	if (!access(p, F_OK))
		snprintf(chg_dir, sizeof(chg_dir), "%s", p);
	dir = opendir(d);
	while (dir && (e = readdir(dir))) {
		if (e->d_name[0] == '.')
			continue;
		snprintf(p, sizeof(p), "%s/%s/type", d, e->d_name);
		if (read_file(p, s, sizeof(s)) <= 0)
			continue;
		snprintf(p, sizeof(p), "%s/%s", d, e->d_name);
		if (!bat_dir[0] && !strcmp(s, "Battery"))
			snprintf(bat_dir, sizeof(bat_dir), "%s", p);
		else if (!chg_dir[0] && strcmp(s, "Battery")) {
			char q[600];

			snprintf(q, sizeof(q), "%s/online", p);
			if (!access(q, F_OK))
				snprintf(chg_dir, sizeof(chg_dir), "%s", p);
		}
	}
	if (dir)
		closedir(dir);
}

static int prop(const char *dir, const char *name, char *s, int len)
{
	char p[600];

	if (!dir[0])
		return -1;
	snprintf(p, sizeof(p), "%s/%s", dir, name);
	return read_file(p, s, len);
}

/* the thresholds as the driver takes them; an end of 100 is no limit */
static void set_limit(struct batt *b, int start, int end)
{
	b->lim = end >= 50 && end <= 99 ? end : 0;
	b->lim_from = start > 0 && start < b->lim ? start : b->lim - 2;
	if (!b->lim)
		b->lim_from = 0;
}

static void read_batt(struct batt *b)
{
	char s[32];
	int start, end;

	if (sim) {
		*b = sim_batt;
		return;
	}
	b->cap = prop(bat_dir, "capacity", s, sizeof(s)) > 0 ? atoi(s) : -1;
	if (b->cap > 100)
		b->cap = 100;
	b->temp = prop(bat_dir, "temp", s, sizeof(s)) > 0 ? atoi(s) : -9999;
	b->online = prop(chg_dir, "online", s, sizeof(s)) > 0 ? atoi(s) != 0 : -1;
	/* the charger's own status (Full is its top-off), else the battery's */
	if (prop(chg_dir, "status", s, sizeof(s)) <= 0 && prop(bat_dir, "status", s, sizeof(s)) <= 0)
		s[0] = 0;
	b->status = !strcmp(s, "Charging") ? ST_CHARGING : !strcmp(s, "Full") ? ST_FULL :
		    !strcmp(s, "Not charging") ? ST_NOT_CHARGING :
		    !strcmp(s, "Discharging") ? ST_DISCHARGING : ST_UNKNOWN;
	if (prop(chg_dir, "health", s, sizeof(s)) <= 0)
		s[0] = 0;
	b->health = !strcmp(s, "Overheat") || !strcmp(s, "Hot") ? H_HOT :
		    !strcmp(s, "Cold") ? H_COLD : H_GOOD;
	/* the charger stops at 46 C by itself; say so from 50 C in any case */
	if (b->temp >= 500)
		b->health = H_HOT;
	/*
	 * The charge limit ("Preserve battery health"), as the init set it
	 * from Ubuntu's choice: the battery's end threshold below 100 %; the
	 * driver charges again below the start threshold, or 2 % below the
	 * end if the start is not below it
	 */
	end = prop(bat_dir, "charge_control_end_threshold", s, sizeof(s)) > 0 ? atoi(s) : 100;
	start = prop(bat_dir, "charge_control_start_threshold", s, sizeof(s)) > 0 ? atoi(s) : 0;
	set_limit(b, start, end);
}

/*
 * Held at the charge limit: at or over its end, or not charging and not
 * yet below where the driver charges again. At the end the gauge may read
 * the end a little before the driver's next look stops the charge: it
 * reads as held already.
 */
static int lim_held(const struct batt *b)
{
	if (!b->lim || b->cap < 0)
		return 0;
	return b->cap >= b->lim ||
	       (b->status != ST_CHARGING && b->status != ST_UNKNOWN && b->cap >= b->lim_from);
}

/* ---- what the screen says --------------------------------------------- */

enum vmode { V_CHARGING, V_LOW, V_FULL, V_PAUSED, V_HOT, V_COLD, V_UNPLUGGED, V_BOOT, V_N };

struct pal {
	float bot[3], top[3];	/* the liquid, at the orb's bottom and top */
	float glow;		/* the halo's strength */
};

/* our own palette: deep teal to mint; amber when low; ember when hot */
static const struct pal pals[V_N] = {
	[V_CHARGING]	= { { 0.035, 0.52, 0.47 }, { 0.42, 0.93, 0.76 }, 0.30 },
	[V_LOW]		= { { 0.78, 0.36, 0.10 }, { 1.00, 0.78, 0.42 }, 0.30 },
	[V_FULL]	= { { 0.10, 0.60, 0.52 }, { 0.62, 0.98, 0.84 }, 0.36 },
	[V_PAUSED]	= { { 0.20, 0.42, 0.46 }, { 0.55, 0.74, 0.76 }, 0.18 },
	[V_HOT]		= { { 0.72, 0.24, 0.12 }, { 0.98, 0.60, 0.40 }, 0.30 },
	[V_COLD]	= { { 0.16, 0.38, 0.86 }, { 0.58, 0.80, 1.00 }, 0.28 },
	[V_UNPLUGGED]	= { { 0.26, 0.30, 0.34 }, { 0.58, 0.63, 0.68 }, 0.12 },
	[V_BOOT]	= { { 0.035, 0.52, 0.47 }, { 0.42, 0.93, 0.76 }, 0.30 },
};

/* the language: 0 English, 1 Russian (lang_check) */
enum { L_EN, L_RU, L_N };
static int lang = L_EN;

static const char *const status_text[L_N][V_N] = {
	[L_EN] = {
		[V_CHARGING]	= "Charging",
		[V_LOW]		= "Charging",
		[V_FULL]	= "Charged",
		[V_PAUSED]	= "Charging paused",
		[V_HOT]		= "The battery is hot",
		[V_COLD]	= "The battery is too cold",
		[V_UNPLUGGED]	= "Charger disconnected",
		[V_BOOT]	= "Turning on…",
	},
	[L_RU] = {
		[V_CHARGING]	= "Заряжается",
		[V_LOW]		= "Заряжается",
		[V_FULL]	= "Заряжено",
		[V_PAUSED]	= "Зарядка приостановлена",
		[V_HOT]		= "Батарея нагрелась",
		[V_COLD]	= "Батарея слишком холодная",
		[V_UNPLUGGED]	= "Зарядка отключена",
		[V_BOOT]	= "Включение…",
	},
};

static const char *const hint_text[L_N][V_N] = {
	[L_EN] = {
		[V_CHARGING]	= "Hold the power button to turn on",
		[V_LOW]		= "Hold the power button to turn on",
		[V_FULL]	= "Hold the power button to turn on",
		[V_PAUSED]	= "Hold the power button to turn on",
		[V_HOT]		= "Charging goes on once it cools down",
		[V_COLD]	= "Charging goes on once it warms up",
		[V_UNPLUGGED]	= "The phone is turning off",
		[V_BOOT]	= "",
	},
	[L_RU] = {
		[V_CHARGING]	= "Удерживайте кнопку питания, чтобы включить",
		[V_LOW]		= "Удерживайте кнопку питания, чтобы включить",
		[V_FULL]	= "Удерживайте кнопку питания, чтобы включить",
		[V_PAUSED]	= "Удерживайте кнопку питания, чтобы включить",
		[V_HOT]		= "Зарядка продолжится, когда она остынет",
		[V_COLD]	= "Зарядка продолжится, когда она согреется",
		[V_UNPLUGGED]	= "Телефон выключается",
		[V_BOOT]	= "",
	},
};

/*
 * The language, once: A13CH_LANG, else the init's /tmp/a13-charger-lang
 * ("ru" or "en"), looked for at each battery read for LANG_WAIT_MS (the
 * init writes it within ~3 s, while it reads the charge limit); English
 * until then and without it
 */
#define LANG_WAIT_MS 8000
static void lang_check(long long t)
{
	static int done;
	char p[600], s[16];
	const char *v = getenv("A13CH_LANG");

	if (done)
		return;
	if (!v) {
		snprintf(p, sizeof(p), "%s/tmp/a13-charger-lang", root);
		v = read_file(p, s, sizeof(s)) > 0 ? s : NULL;
	}
	if (v) {
		lang = !strncmp(v, "ru", 2) ? L_RU : L_EN;
		done = 1;
		logm("language: %s", lang == L_RU ? "Russian" : "English");
	} else if (t - t_start >= LANG_WAIT_MS) {
		done = 1;
		logm("language: none from the init in %d ms: English", LANG_WAIT_MS);
	}
}

static enum vmode vmode_of(const struct batt *b, int unplugged)
{
	if (unplugged)
		return V_UNPLUGGED;
	if (b->health == H_HOT)
		return V_HOT;
	if (b->health == H_COLD)
		return V_COLD;
	if (b->status == ST_FULL || b->cap >= 100 || lim_held(b))
		return V_FULL;
	if (b->status == ST_NOT_CHARGING)
		return V_PAUSED;
	return b->cap >= 0 && b->cap < 15 ? V_LOW : V_CHARGING;
}

/*
 * The status line: the mode's, with the charge limit's target when there
 * is one: "Charging to 80 %" under it, "Charged to 80 %" held at it,
 * "Charge limit — 80 %" held well over it (charged further before the
 * limit was set, or the gauge's own drift)
 */
static void status_line(char *s, size_t n, enum vmode m, const struct batt *b)
{
	int ru = lang == L_RU;

	if (b->lim && (m == V_CHARGING || m == V_LOW))
		snprintf(s, n, ru ? "Заряжается до %d %%" : "Charging to %d %%", b->lim);
	else if (b->lim && m == V_FULL && b->cap < 100)
		snprintf(s, n, b->cap > b->lim + 2 ?
			 (ru ? "Предел зарядки — %d %%" : "Charge limit — %d %%") :
			 (ru ? "Заряжено до %d %%" : "Charged to %d %%"), b->lim);
	else
		snprintf(s, n, "%s", status_text[lang][m]);
}

/* ---- the canvas -------------------------------------------------------- */

static uint32_t *shadow;	/* the whole screen, in RAM, XRGB8888 */
static int W, H;
static float U;			/* layout unit: 1 at 1080 px wide */

/* 4x4 ordered dither, so that the dark gradients do not band */
static const float bayer[4][4] = {
	{ 0.0 / 16, 8.0 / 16, 2.0 / 16, 10.0 / 16 },
	{ 12.0 / 16, 4.0 / 16, 14.0 / 16, 6.0 / 16 },
	{ 3.0 / 16, 11.0 / 16, 1.0 / 16, 9.0 / 16 },
	{ 15.0 / 16, 7.0 / 16, 13.0 / 16, 5.0 / 16 },
};

static inline float clampf(float x, float a, float b)
{
	return x < a ? a : x > b ? b : x;
}

static inline float smooth(float a, float b, float x)
{
	float t = clampf((x - a) / (b - a), 0, 1);

	return t * t * (3 - 2 * t);
}

static inline uint32_t pack(const float c[3], int x, int y)
{
	float d = bayer[y & 3][x & 3];
	int r = (int)(clampf(c[0], 0, 1) * 255 + d);
	int g = (int)(clampf(c[1], 0, 1) * 255 + d);
	int b = (int)(clampf(c[2], 0, 1) * 255 + d);

	return (uint32_t)(r > 255 ? 255 : r) << 16 | (uint32_t)(g > 255 ? 255 : g) << 8 |
	       (uint32_t)(b > 255 ? 255 : b);
}

/* the background: ink blue-black, a touch lighter at the top */
static void bg_at(int y, float c[3])
{
	float t = (float)y / H;

	c[0] = 0.040f - 0.022f * t;
	c[1] = 0.048f - 0.024f * t;
	c[2] = 0.064f - 0.030f * t;
}

/* ---- the scene ----------------------------------------------------------- */

struct spring {
	float x, v, target, omega, zeta;
};

static void spring_step(struct spring *s, float dt)
{
	/* semi-implicit Euler in 4 ms steps: stable for these stiffnesses */
	while (dt > 0) {
		float h = dt > 0.004f ? 0.004f : dt;
		float a = -s->omega * s->omega * (s->x - s->target) - 2 * s->zeta * s->omega * s->v;

		s->v += a * h;
		s->x += s->v * h;
		dt -= h;
	}
}

static struct scene {
	float t;			/* seconds */
	struct spring jelly;		/* the orb's scale */
	struct spring level;		/* the liquid's level, 0..1 */
	struct spring tilt;		/* the surface's angle, rad (0: level) */
	float tilt_k;			/* gravity in the screen's plane, g */
	float kick;			/* the wave's extra height, decays */
	float ring;			/* the power key's hold, 0..1 */
	float shown_t;			/* when the screen came on */
	float text_t;			/* when the text changed */
	enum vmode mode, from;
	float mode_t;			/* when the mode changed */
	char status[64];		/* the status line */
	int cap;
	struct pal pal;			/* now */
} sc;

static float cx, cy, R;			/* the orb */

/*
 * The surface's angle: pulled to gravity's direction as hard as gravity
 * lies in the screen's plane (a pendulum's spring: none lying flat, so the
 * liquid stays where it was), damped the same at any pull. Upright: a slosh
 * at about 1 Hz, a third over and back, settled in a second or two.
 */
#define TILT_W		(2 * (float)M_PI * 1.05f)
#define TILT_ZETA	0.34f

static void tilt_step(struct spring *s, float k, float dt)
{
	while (dt > 0) {
		float h = dt > 0.004f ? 0.004f : dt;
		float a = -TILT_W * TILT_W * k * (s->x - s->target) - 2 * TILT_ZETA * TILT_W * s->v;

		s->v += a * h;
		s->x += s->v * h;
		dt -= h;
	}
}

static void layout(void)
{
	U = W / 1080.0f;
	cx = W / 2.0f;
	cy = H * 0.40f;
	R = 270 * U;
}

static void mix3(float *o, const float *a, const float *b, float t)
{
	for (int i = 0; i < 3; i++)
		o[i] = a[i] + (b[i] - a[i]) * t;
}

static void scene_advance(float t)
{
	float dt = t - sc.t;
	float k = smooth(0, 0.7f, t - sc.mode_t);

	if (dt > 0.25f)
		dt = 0.25f;	/* after a screen-off: no catching up */
	if (dt > 0) {
		spring_step(&sc.jelly, dt);
		spring_step(&sc.level, dt);
		tilt_step(&sc.tilt, sc.tilt_k, dt);
		sc.kick *= expf(-dt / 0.9f);
	}
	sc.t = t;
	mix3(sc.pal.bot, pals[sc.from].bot, pals[sc.mode].bot, k);
	mix3(sc.pal.top, pals[sc.from].top, pals[sc.mode].top, k);
	sc.pal.glow = pals[sc.from].glow + (pals[sc.mode].glow - pals[sc.from].glow) * k;
}

/* the screen comes on: the orb pops in, the liquid rises to the charge */
static void scene_show(float t)
{
	float f = sc.cap < 0 ? 0 : sc.cap / 100.0f;

	sc.jelly = (struct spring){ 0.80f, 0, 1, 2 * (float)M_PI * 1.7f, 0.30f };
	sc.level = (struct spring){ f > 0.3f ? f - 0.3f : 0, 0, f, 2 * (float)M_PI * 0.75f, 0.55f };
	sc.kick = 14 * U;
	sc.shown_t = sc.text_t = t;
	sc.t = t;
}

static void scene_set_mode(enum vmode m, float t)
{
	if (m == sc.mode)
		return;
	sc.from = sc.mode;
	sc.mode = m;
	sc.mode_t = t;
	sc.text_t = t;
}

static void scene_set_status(const char *s, float t)
{
	if (!strcmp(s, sc.status))
		return;
	snprintf(sc.status, sizeof(sc.status), "%s", s);
	sc.text_t = t;
}

static void scene_set_cap(int cap, float t)
{
	if (cap == sc.cap)
		return;
	sc.cap = cap;
	sc.level.target = cap < 0 ? 0 : cap / 100.0f;
	sc.text_t = t;
	(void)t;
}

/* the glow's falloff outside the orb, per quarter pixel (in U) */
#define GLOW_N 400
static float glow_lut[GLOW_N];

static void glow_init(void)
{
	for (int i = 0; i < GLOW_N; i++) {
		float x = i / 4.0f;

		glow_lut[i] = expf(-(x / 26) * (x / 26));
	}
}

struct bubble {
	float x, y, r, a;
};

/* the orb's region: the orb at its largest, the glow, the hold ring */
static void orb_box(int *x0, int *y0, int *x1, int *y1)
{
	float m = R * 1.08f + 72 * U;

	*x0 = cx - m < 0 ? 0 : (int)(cx - m);
	*x1 = cx + m > W ? W : (int)(cx + m) + 1;
	*y0 = cy - m < 0 ? 0 : (int)(cy - m);
	*y1 = cy + m > H ? H : (int)(cy + m) + 1;
}

/*
 * The surface's distance from the centre, in radii along "down", for the
 * liquid to fill the fraction f of the orb's area: a chord whose segment
 * has the angle b, b - sin b = 2 pi f (Newton, kept inside a bracket).
 * A disc looks the same turned, so the angle does not enter.
 */
static float chord_u(float f)
{
	float k = 2 * (float)M_PI * clampf(f, 0, 1), lo = 0, hi = 2 * (float)M_PI, b = k;

	for (int i = 0; i < 12; i++) {
		float e = b - sinf(b) - k, d = 1 - cosf(b), nb;

		if (e > 0)
			hi = b;
		else
			lo = b;
		nb = d > 1e-6f ? b - e / d : lo - 1;
		b = nb > lo && nb < hi ? nb : (lo + hi) / 2;
	}
	return cosf(b / 2);
}

/* the liquid's colour by depth along "down", 0 (the orb's top side) to 1 */
#define LIQ_N 512

static void liquid_at(float g, float o[3])
{
	mix3(o, sc.pal.top, sc.pal.bot, g);
	for (int i = 0; i < 3; i++)
		o[i] *= 0.82f + 0.18f * (1 - g);
}

static void draw_orb(void)
{
	int x0, y0, x1, y1, nb = 0;
	float s = sc.jelly.x, sv = sc.jelly.v;
	/* squash and stretch: taller while it grows, wider while it settles */
	float sx = s * (1 - 0.028f * sv), sy = s * (1 + 0.028f * sv);
	float t = sc.t;
	int full = sc.mode == V_FULL, fizz = sc.mode == V_CHARGING || sc.mode == V_LOW;
	/* the waves: calm, kicked, stirred by the level's and the angle's speed */
	float amp = (full ? 2.5f : 7.0f) * U + sc.kick + 40 * U * fabsf(sc.level.v) +
		    clampf(5 * U * fabsf(sc.tilt.v), 0, 30 * U);
	float lv = clampf(sc.level.x, 0, 1);
	/*
	 * Local coordinates (the orb's centre, unsquashed): "down" is n, the
	 * surface runs along t; the liquid is where p.n > c + wave(p.t). Its
	 * area is the charge (full leaves a sliver of glass, so it still reads
	 * as liquid)
	 */
	float th = sc.tilt.x, nx = sinf(th), ny = cosf(th), tx = ny, ty = -nx;
	float c = R * chord_u(lv * 0.981f);
	float px = (sx + sy) / 2;	/* local to pixels, near enough */
	float glow = sc.pal.glow * (0.82f + 0.18f * sinf(t * 2 * (float)M_PI /
				   (sc.mode == V_HOT ? 1.6f : 4.2f)));
	float rr = R + 30 * U, rw = 3.2f * U;	/* the hold ring */
	float ra = sc.ring * 2 * (float)M_PI;
	float ex = sinf(ra) * rr, ey = -cosf(ra) * rr;	/* its end */
	struct bubble bub[8];
	static float *wave;
	static int wave_n;
	int wo;

	orb_box(&x0, &y0, &x1, &y1);
	/* the surface's height along it, per local pixel, from -wo to +wo */
	wo = (int)(R * 1.10f + 72 * U) + 2;
	if (wave_n < 2 * wo + 2) {
		free(wave);
		wave_n = 2 * wo + 2;
		wave = malloc(sizeof(*wave) * wave_n);
		if (!wave) {
			wave_n = 0;
			return;
		}
	}
	for (int i = 0; i < 2 * wo + 2; i++) {
		float l = i - wo;

		wave[i] = c + amp * (sinf(l * 2 * (float)M_PI / (1.35f * R) + t * 1.5f) +
				     0.45f * sinf(l * 2 * (float)M_PI / (0.62f * R) - t * 2.3f + 1.3f)) /
				    1.45f;
	}
	/* bubbles rise from the bottom while charging, against gravity */
	for (int i = 0; fizz && i < 7; i++) {
		float per = 3.6f + 1.8f * fmodf(i * 0.618f, 1);
		float p = fmodf(t / per + i * 0.37f, 1);
		float bs = (-0.55f + 1.1f * fmodf(i * 0.754f + 0.13f, 1)) * R + 6 * U * sinf(t * 1.7f + i);
		float br = (4 + 5.5f * fmodf(i * 0.29f + 0.4f, 1)) * U;
		float bot = sqrtf(R * R - bs * bs) - br - 6 * U;
		float top = c + amp + br, bq;

		if (bot - top < 20 * U)
			continue;
		bq = bot + (top - bot) * p;
		bub[nb].x = bs * tx + bq * nx;
		bub[nb].y = bs * ty + bq * ny;
		bub[nb].r = br;
		bub[nb].a = 0.42f * smooth(0, 0.12f, p) * (1 - smooth(0.78f, 1, p));
		nb++;
	}

	/*
	 * Most pixels are plain: the background beyond the glow, the liquid
	 * deep below its surface, the empty glass; their colour depends on the
	 * row, or for the liquid on its depth, only. Only the edges, the
	 * surface, the bubbles and the hold ring take the full path.
	 */
	float rout = R + 62 * U / sx, rin = R - 24 * U / sx;
	float rout2 = rout * rout, rin2 = rin * rin;
	float rlo = rr - rw - 2, rhi = rr + rw + 2;
	float isx = 1 / sx, deep = 8 * U / px, qk = (LIQ_N - 1) / (2 * R);
	static float gtab[GLOW_N][3], ltab[LIQ_N][3];
	static uint32_t lpk[16][LIQ_N];

	/* the halo's colour by distance, for this frame */
	for (int i = 0; i < GLOW_N; i++)
		for (int k = 0; k < 3; k++)
			gtab[i][k] = (sc.pal.bot[k] * 0.5f + sc.pal.top[k] * 0.18f) * glow * glow_lut[i] * 0.55f;
	/* the liquid's colour by depth, and packed for each place of the dither (new colours only) */
	static float lpal[6] = { -1 };

	if (memcmp(lpal, sc.pal.bot, sizeof(sc.pal.bot)) || memcmp(lpal + 3, sc.pal.top, sizeof(sc.pal.top))) {
		memcpy(lpal, sc.pal.bot, sizeof(sc.pal.bot));
		memcpy(lpal + 3, sc.pal.top, sizeof(sc.pal.top));
		for (int i = 0; i < LIQ_N; i++) {
			liquid_at((float)i / (LIQ_N - 1), ltab[i]);
			for (int k = 0; k < 16; k++)
				lpk[k][i] = pack(ltab[i], k & 3, k >> 2);
		}
	}

	for (int y = y0; y < y1; y++) {
		float bg[3], ly = (y - cy) / sy;
		float gl[3];
		uint32_t *row = shadow + (size_t)y * W, bgpk[4], gpk[4];
		const uint32_t (*lrow)[LIQ_N] = &lpk[(y & 3) << 2];
		int rb[8], nrb = 0, bxl[8], bxh[8];

		bg_at(y, bg);
		for (int i = 0; i < 3; i++)
			gl[i] = bg[i] * 0.6f + sc.pal.top[i] * 0.035f;
		for (int i = 0; i < 4; i++) {
			bgpk[i] = pack(bg, i, y);
			gpk[i] = pack(gl, i, y);
		}
		/* the bubbles across this row, and their columns */
		for (int b = 0; b < nb; b++)
			if (fabsf(ly - bub[b].y) * sy < bub[b].r + 2) {
				bxl[nrb] = (int)(cx + bub[b].x * sx - bub[b].r - 3);
				bxh[nrb] = (int)(cx + bub[b].x * sx + bub[b].r + 3);
				rb[nrb++] = b;
			}
		for (int x = x0; x < x1; x++) {
			float lx = (x - cx) * isx, d2 = lx * lx + ly * ly, d, q, wl, dl;
			int wi;

			if (sc.ring > 0) {
				float hx = x - cx, hy = y - cy, p2 = hx * hx + hy * hy;

				if (p2 > rlo * rlo && p2 < rhi * rhi)
					goto full;
			}
			if (d2 > rout2) {
				row[x] = bgpk[x & 3];
				continue;
			}
			if (d2 < rin2) {
				/* depth below the surface, in local pixels */
				q = lx * nx + ly * ny;
				wl = lx * tx + ly * ty + wo;
				wi = (int)wl;
				dl = q - (wave[wi] + (wave[wi + 1] - wave[wi]) * (wl - wi));
				if (dl > deep) {
					int k = 0;

					while (k < nrb && (x < bxl[k] || x > bxh[k]))
						k++;
					if (k == nrb) {
						row[x] = lrow[x & 3][(int)((q + R) * qk)];
						continue;
					}
				}
				if (dl * px < -1) {
					row[x] = gpk[x & 3];
					continue;
				}
			}
full:
			d = sqrtf(d2);
			float c3[3] = { bg[0], bg[1], bg[2] };
			float e = (d - R) * sx;	/* outside the orb, in pixels */

			/* the halo */
			if (e > -2) {
				int gi = e <= 0 ? 0 : (int)(e * 4 / U);

				if (gi < GLOW_N)
					for (int i = 0; i < 3; i++)
						c3[i] += gtab[gi][i];
			}
			/* the orb */
			if (e < 1) {
				float cov = clampf(0.5f - e, 0, 1);
				float in[3], lq[3];
				float lc;
				/* light from the upper left, along the inside of the rim */
				float hl = smooth(R - 22 * U, R - 2 * U, d) *
					   clampf(-(lx + ly) / (1.414f * R), 0, 1);

				q = lx * nx + ly * ny;
				wl = clampf(lx * tx + ly * ty + wo, 0, 2 * wo);
				wi = (int)wl;
				/* below the surface, px */
				dl = (q - (wave[wi] + (wave[wi + 1] - wave[wi]) * (wl - wi))) * px;
				lc = clampf(dl + 0.5f, 0, 1);
				/* the glass: dark, tinted by the liquid, a soft highlight */
				for (int i = 0; i < 3; i++)
					in[i] = bg[i] * 0.6f + sc.pal.top[i] * 0.035f + hl * hl * 0.10f;
				if (lc > 0) {
					/* its depth's colour (deeper is darker), a bright edge on top */
					memcpy(lq, ltab[(int)clampf((q + R) * qk, 0, LIQ_N - 1)], sizeof(lq));
					if (dl < 7 * U) {
						float m = (1 - clampf(dl / (7 * U), 0, 1)) * 0.30f;

						for (int i = 0; i < 3; i++)
							lq[i] += (1 - lq[i]) * m;
					}
					for (int k = 0; k < nrb; k++) {
						int b = rb[k];
						float bx = lx - bub[b].x, by = ly - bub[b].y;
						float bd = sqrtf(bx * bx + by * by) * sx;

						if (bd < bub[b].r + 1) {
							float a = bub[b].a * clampf(bub[b].r - bd + 0.5f, 0, 1) *
								  (0.35f + 0.65f * smooth(bub[b].r - 2.6f * U, bub[b].r, bd));

							for (int i = 0; i < 3; i++)
								lq[i] += (1 - lq[i]) * a;
						}
					}
					for (int i = 0; i < 3; i++)
						in[i] += (lq[i] - in[i]) * lc;
				}
				/* the glass's reflection, over the liquid too */
				for (int i = 0; i < 3; i++)
					c3[i] += (in[i] + (1 - in[i]) * hl * hl * 0.16f * lc - c3[i]) * cov;
			}
			/* the glass's rim */
			if (fabsf(e) < 8 * U) {
				float rim = expf(-(e / (1.6f * U)) * (e / (1.6f * U))) * 0.16f;

				for (int i = 0; i < 3; i++)
					c3[i] += (0.85f + 0.15f * sc.pal.top[i] - c3[i]) * rim;
			}
			/* the power key's hold: an arc from the top, clockwise */
			if (sc.ring > 0) {
				float hx = x - cx, hy = y - cy;
				float pr = sqrtf(hx * hx + hy * hy), dd;

				if (pr < rlo || pr > rhi)
					goto done;
				float a = atan2f(hx, -hy);

				if (a < 0)
					a += 2 * (float)M_PI;
				if (a <= ra)
					dd = fabsf(pr - rr) - rw;
				else {
					float d1 = sqrtf(hx * hx + (hy + rr) * (hy + rr));
					float dd2 = sqrtf((hx - ex) * (hx - ex) + (hy - ey) * (hy - ey));

					dd = (d1 < dd2 ? d1 : dd2) - rw;
				}
				/* the whole track, faint, under the arc */
				float dt = fabsf(pr - rr) - rw;

				if (dt < 1) {
					float a1 = clampf(0.5f - dt, 0, 1) * 0.10f;

					for (int i = 0; i < 3; i++)
						c3[i] += (sc.pal.top[i] - c3[i]) * a1;
				}
				if (dd < 1) {
					float a2 = clampf(0.5f - dd, 0, 1) * 0.95f;

					for (int i = 0; i < 3; i++)
						c3[i] += (sc.pal.top[i] - c3[i]) * a2;
				}
			}
done:
			row[x] = pack(c3, x, y);
		}
	}
}

/* ---- text ------------------------------------------------------------------ */

static const struct a13ch_glyph *glyph(int face, unsigned int cp)
{
	for (int i = 0; i < A13CH_NGLYPHS; i++)
		if (a13ch_glyphs[i].face == face && a13ch_glyphs[i].cp == cp)
			return &a13ch_glyphs[i];
	return NULL;
}

static unsigned int next_cp(const unsigned char **s)
{
	const unsigned char *p = *s;
	unsigned int c = *p++;

	if (c >= 0xe0 && p[0] && p[1]) {
		c = (c & 15) << 12 | (p[0] & 63) << 6 | (p[1] & 63);
		p += 2;
	} else if (c >= 0xc0 && p[0]) {
		c = (c & 31) << 6 | (p[0] & 63);
		p += 1;
	}
	*s = p;
	return c;
}

static int text_width(int face, const char *s)
{
	const unsigned char *p = (const unsigned char *)s;
	int w = 0;

	while (*p) {
		const struct a13ch_glyph *g = glyph(face, next_cp(&p));

		w += g ? g->adv : a13ch_faces[face].ascent / 3;
	}
	return w;
}

/*
 * One line, from x on the baseline: coverage blended over what is in the
 * shadow already, clipped to rows [cy0, cy1)
 */
static void draw_text(int face, const char *s, int x, int base, const float col[3], float alpha,
		      int cy0, int cy1)
{
	const unsigned char *p = (const unsigned char *)s;

	while (*p) {
		const struct a13ch_glyph *g = glyph(face, next_cp(&p));

		if (!g) {
			x += a13ch_faces[face].ascent / 3;
			continue;
		}
		for (int j = 0; j < g->h; j++) {
			int y = base - g->top + j;

			if (y < cy0 || y >= cy1 || y < 0 || y >= H)
				continue;
			for (int i = 0; i < g->w; i++) {
				int px = x + g->left + i;
				unsigned int a = a13ch_bits[g->off + j * g->w + i];
				uint32_t *d = shadow + (size_t)y * W + px;
				float k, c[3];

				if (!a || px < 0 || px >= W)
					continue;
				k = a / 255.0f * alpha;
				c[0] = (*d >> 16 & 255) / 255.0f;
				c[1] = (*d >> 8 & 255) / 255.0f;
				c[2] = (*d & 255) / 255.0f;
				for (int m = 0; m < 3; m++)
					c[m] += (col[m] - c[m]) * k;
				*d = pack(c, px, y);
			}
		}
		x += g->adv;
	}
}

/* the text's region: below the orb's, to the bottom */
static void text_box(int *y0, int *y1)
{
	int a, b, c, d;

	orb_box(&a, &b, &c, &d);
	*y0 = d;
	*y1 = H;
}

static float ease_out(float t)
{
	t = clampf(t, 0, 1);
	return 1 - (1 - t) * (1 - t) * (1 - t);
}

static void draw_texts(void)
{
	int y0, y1, base, w1, w2;
	float t = sc.t - sc.text_t;
	float a = ease_out((sc.t - sc.shown_t - 0.10f) / 0.45f);
	float fade = ease_out(t / 0.35f);	/* a change cross-fades in */
	float dy = (1 - a) * 26 * U;
	char num[16];
	static const float white[3] = { 0.93f, 0.96f, 0.97f };
	static const float grey[3] = { 0.50f, 0.56f, 0.62f };
	float st[3];

	text_box(&y0, &y1);
	for (int y = y0; y < y1; y++) {
		float bg[3];
		uint32_t *row = shadow + (size_t)y * W;

		bg_at(y, bg);
		for (int x = 0; x < W; x++)
			row[x] = pack(bg, x, y);
	}
	if (sc.mode == V_BOOT)
		a = 1, dy = 0;
	a *= fade < 0.35f ? 0.35f + fade : 1;
	if (sc.cap >= 0)
		snprintf(num, sizeof(num), "%d", sc.cap);
	else
		snprintf(num, sizeof(num), "--");
	/* the per cent: big light digits, the sign smaller beside them */
	base = (int)(cy + R + 345 * U + dy);
	w1 = text_width(0, num);
	w2 = text_width(1, "%");
	draw_text(0, num, (int)(cx - (w1 + w2) / 2), base, white, a, y0, y1);
	draw_text(1, "%", (int)(cx - (w1 + w2) / 2 + w1 - 4 * U), base, grey, a, y0, y1);
	/* the status, in the liquid's light colour */
	mix3(st, sc.pal.top, white, 0.35f);
	base += (int)(110 * U);
	draw_text(2, sc.status, (int)(cx - text_width(2, sc.status) / 2), base,
		  st, a * 0.95f, y0, y1);
	/* the hint, near the bottom */
	base = (int)(H - 190 * U + dy * 0.5f);
	draw_text(3, hint_text[lang][sc.mode], (int)(cx - text_width(3, hint_text[lang][sc.mode]) / 2),
		  base, grey, a * 0.85f, y0, y1);
}

static void draw_all(void)
{
	for (int y = 0; y < H; y++) {
		float bg[3];

		bg_at(y, bg);
		for (int x = 0; x < W; x++)
			shadow[(size_t)y * W + x] = pack(bg, x, y);
	}
	draw_orb();
	draw_texts();
}

/* ---- the display: DRM dumb buffers, or nothing (the simulation) ---------- */

struct dbuf {
	uint32_t handle, pitch, fb;
	uint64_t size;
	uint8_t *map;
};

static int dfd = -1;
static uint32_t crtc_id, conn_id, dpms_prop;
static struct drm_mode_modeinfo dmode;
static struct dbuf bufs[2];
static int front, flip_pending, can_flip = 1;
static int buf_dirty[2][2];	/* per buffer: all of it, the text behind */

static int dio(unsigned long req, void *arg)
{
	int r;

	do
		r = ioctl(dfd, req, arg);
	while (r < 0 && (errno == EINTR || errno == EAGAIN));
	return r;
}

static int drm_driver_is(int fd, const char *name)
{
	char n[32] = "";
	struct drm_version v = { .name_len = sizeof(n) - 1, .name = n };

	if (ioctl(fd, DRM_IOCTL_VERSION, &v))
		return 0;
	n[sizeof(n) - 1] = 0;
	return !strcmp(n, name);
}

/* the first connected connector of the card, with its mode and CRTC */
static int drm_pick(void)
{
	struct drm_mode_card_res res = { 0 };
	uint32_t conns[16], crtcs[8], encs[16];

	if (dio(DRM_IOCTL_MODE_GETRESOURCES, &res))
		return -1;
	if (res.count_connectors > 16)
		res.count_connectors = 16;
	if (res.count_crtcs > 8)
		res.count_crtcs = 8;
	if (res.count_encoders > 16)
		res.count_encoders = 16;
	res.connector_id_ptr = (uintptr_t)conns;
	res.crtc_id_ptr = (uintptr_t)crtcs;
	res.encoder_id_ptr = (uintptr_t)encs;
	res.count_fbs = 0;
	if (dio(DRM_IOCTL_MODE_GETRESOURCES, &res))
		return -1;
	for (unsigned int i = 0; i < res.count_connectors; i++) {
		struct drm_mode_get_connector c = { .connector_id = conns[i] };
		struct drm_mode_modeinfo modes[32];
		uint32_t props[32], encids[8];
		uint64_t vals[32];
		struct drm_mode_get_encoder e = { 0 };
		int m = 0;

		if (dio(DRM_IOCTL_MODE_GETCONNECTOR, &c) || c.connection != 1 || !c.count_modes)
			continue;
		c.count_modes = c.count_modes > 32 ? 32 : c.count_modes;
		c.count_props = c.count_props > 32 ? 32 : c.count_props;
		c.count_encoders = c.count_encoders > 8 ? 8 : c.count_encoders;
		c.modes_ptr = (uintptr_t)modes;
		c.props_ptr = (uintptr_t)props;
		c.prop_values_ptr = (uintptr_t)vals;
		c.encoders_ptr = (uintptr_t)encids;
		if (dio(DRM_IOCTL_MODE_GETCONNECTOR, &c))
			continue;
		for (unsigned int k = 0; k < c.count_modes; k++)
			if (modes[k].type & DRM_MODE_TYPE_PREFERRED) {
				m = k;
				break;
			}
		dmode = modes[m];
		conn_id = c.connector_id;
		crtc_id = 0;
		e.encoder_id = c.encoder_id ? c.encoder_id : (c.count_encoders ? encids[0] : 0);
		if (e.encoder_id && !dio(DRM_IOCTL_MODE_GETENCODER, &e)) {
			crtc_id = e.crtc_id;
			for (unsigned int k = 0; !crtc_id && k < res.count_crtcs; k++)
				if (e.possible_crtcs & 1u << k)
					crtc_id = crtcs[k];
		}
		if (!crtc_id && res.count_crtcs)
			crtc_id = crtcs[0];
		for (unsigned int k = 0; k < c.count_props; k++) {
			char name[DRM_PROP_NAME_LEN] = "";
			struct drm_mode_get_property p = { .prop_id = props[k] };

			if (!dio(DRM_IOCTL_MODE_GETPROPERTY, &p)) {
				memcpy(name, p.name, sizeof(name));
				name[sizeof(name) - 1] = 0;
				if (!strcmp(name, "DPMS"))
					dpms_prop = props[k];
			}
		}
		return crtc_id ? 0 : -1;
	}
	return -1;
}

static int drm_buf(struct dbuf *b)
{
	struct drm_mode_create_dumb c = { .height = dmode.vdisplay, .width = dmode.hdisplay, .bpp = 32 };
	struct drm_mode_fb_cmd f = { 0 };
	struct drm_mode_map_dumb m = { 0 };

	if (dio(DRM_IOCTL_MODE_CREATE_DUMB, &c))
		return -1;
	b->handle = c.handle;
	b->pitch = c.pitch;
	b->size = c.size;
	f.width = dmode.hdisplay;
	f.height = dmode.vdisplay;
	f.pitch = c.pitch;
	f.bpp = 32;
	f.depth = 24;
	f.handle = c.handle;
	if (dio(DRM_IOCTL_MODE_ADDFB, &f))
		return -1;
	b->fb = f.fb_id;
	m.handle = c.handle;
	if (dio(DRM_IOCTL_MODE_MAP_DUMB, &m))
		return -1;
	b->map = mmap(NULL, c.size, PROT_READ | PROT_WRITE, MAP_SHARED, dfd, m.offset);
	return b->map == MAP_FAILED ? -1 : 0;
}

static int drm_setcrtc(int i)
{
	struct drm_mode_crtc c = {
		.set_connectors_ptr = (uintptr_t)&conn_id, .count_connectors = 1,
		.crtc_id = crtc_id, .fb_id = bufs[i].fb, .mode_valid = 1, .mode = dmode,
	};

	return dio(DRM_IOCTL_MODE_SETCRTC, &c);
}

/*
 * The panel's card: mediatek-drm's, else any card with a connected output
 * (simpledrm over LK's framebuffer). Waits a little for a late probe.
 */
static int drm_open(void)
{
	char path[32];

	for (int tries = 0; tries < 30; tries++) {
		for (int pass = 0; pass < 2; pass++)
			for (int i = 0; i < 8; i++) {
				snprintf(path, sizeof(path), "/dev/dri/card%d", i);
				dfd = open(path, O_RDWR | O_CLOEXEC);
				if (dfd < 0)
					continue;
				if ((pass || drm_driver_is(dfd, "mediatek")) && !drm_pick()) {
					logm("display %s, %ux%u", path, dmode.hdisplay, dmode.vdisplay);
					return 0;
				}
				close(dfd);
				dfd = -1;
			}
		usleep(100000);
	}
	return -1;
}

static int drm_init(void)
{
	if (drm_open())
		return -1;
	W = dmode.hdisplay;
	H = dmode.vdisplay;
	if (drm_buf(&bufs[0]) || drm_buf(&bufs[1]))
		return -1;
	memset(bufs[0].map, 0, bufs[0].size);
	memset(bufs[1].map, 0, bufs[1].size);
	front = 0;
	return drm_setcrtc(0);
}

static void drm_dpms(int on)
{
	struct drm_mode_connector_set_property p = { .value = on ? 0 : 3, .prop_id = dpms_prop,
						     .connector_id = conn_id };

	if (dfd < 0)
		return;
	if (dpms_prop)
		dio(DRM_IOCTL_MODE_SETPROPERTY, &p);
	if (on)
		drm_setcrtc(front);
}

static void copy_rows(struct dbuf *b, int x0, int y0, int x1, int y1)
{
	for (int y = y0; y < y1; y++)
		memcpy(b->map + (size_t)y * b->pitch + x0 * 4, shadow + (size_t)y * W + x0,
		       (size_t)(x1 - x0) * 4);
}

/* ---- the simulation's picture ---------------------------------------------- */

static float sim_bl = 1;	/* the backlight's fraction of "on", for shots */
static int sim_dark;

#ifdef A13CH_PNG
static void put32(unsigned char *p, uint32_t v)
{
	p[0] = v >> 24;
	p[1] = v >> 16;
	p[2] = v >> 8;
	p[3] = v;
}

static void chunk(FILE *f, const char *type, const unsigned char *d, uint32_t n)
{
	unsigned char h[8];
	uint32_t crc = crc32(0, (const unsigned char *)type, 4);

	put32(h, n);
	memcpy(h + 4, type, 4);
	fwrite(h, 1, 8, f);
	if (n)
		fwrite(d, 1, n, f);
	crc = crc32(crc, d, n);
	put32(h, crc);
	fwrite(h, 1, 4, f);
}

static void write_png(const char *path)
{
	size_t rl = (size_t)W * 3 + 1, n = rl * H;
	unsigned char *raw = malloc(n), ihdr[13];
	uLongf zn = compressBound(n);
	unsigned char *z = malloc(zn);
	FILE *f = fopen(path, "wb");

	if (!raw || !z || !f) {
		fprintf(stderr, "cannot write %s\n", path);
		exit(1);
	}
	for (int y = 0; y < H; y++) {
		raw[y * rl] = 0;
		for (int x = 0; x < W; x++) {
			uint32_t p = sim_dark ? 0 : shadow[(size_t)y * W + x];
			float k = sim_bl;

			raw[y * rl + 1 + x * 3] = (p >> 16 & 255) * k;
			raw[y * rl + 2 + x * 3] = (p >> 8 & 255) * k;
			raw[y * rl + 3 + x * 3] = (p & 255) * k;
		}
	}
	compress2(z, &zn, raw, n, 9);
	fwrite("\x89PNG\r\n\x1a\n", 1, 8, f);
	put32(ihdr, W);
	put32(ihdr + 4, H);
	ihdr[8] = 8;
	ihdr[9] = 2;
	ihdr[10] = ihdr[11] = ihdr[12] = 0;
	chunk(f, "IHDR", ihdr, 13);
	chunk(f, "IDAT", z, zn);
	chunk(f, "IEND", NULL, 0);
	fclose(f);
	free(raw);
	free(z);
}
#else
static void write_png(const char *path)
{
	(void)path;
}
#endif

/* the surface still turns, or waves are still kicked up: full frame rate */
static int liquid_moving(void)
{
	return fabsf(sc.tilt.v) > 0.02f || (sc.tilt_k > 0 && fabsf(sc.tilt.x - sc.tilt.target) > 0.01f) ||
	       sc.kick > 4 * U;
}

/* ---- present a frame ---------------------------------------------------------- */

static int orb_only;	/* the text is settled: only the orb changes */

static void render_frame(void)
{
	int x0, y0, x1, y1, ty0, ty1;
	int text_moving = sc.t - sc.shown_t < 0.8f || sc.t - sc.text_t < 0.5f;
	int back;

	if (!orb_only) {
		/* a whole new screen, for both buffers */
		draw_all();
		buf_dirty[0][0] = buf_dirty[1][0] = 1;
	} else {
		draw_orb();
		if (text_moving) {
			draw_texts();
			buf_dirty[0][1] = buf_dirty[1][1] = 1;
		}
	}
	orb_only = 1;
	if (sim || dfd < 0)
		return;
	orb_box(&x0, &y0, &x1, &y1);
	text_box(&ty0, &ty1);
	back = can_flip ? !front : front;
	if (buf_dirty[back][0]) {
		copy_rows(&bufs[back], 0, 0, W, H);
	} else {
		copy_rows(&bufs[back], x0, y0, x1, y1);
		if (buf_dirty[back][1])
			copy_rows(&bufs[back], 0, ty0, W, ty1);
	}
	buf_dirty[back][0] = buf_dirty[back][1] = 0;
	if (back != front) {
		struct drm_mode_crtc_page_flip f = { .crtc_id = crtc_id, .fb_id = bufs[back].fb,
						     .flags = DRM_MODE_PAGE_FLIP_EVENT };

		if (dio(DRM_IOCTL_MODE_PAGE_FLIP, &f)) {
			logm("no page flips (%d), drawing in place", errno);
			can_flip = 0;
			copy_rows(&bufs[front], 0, 0, W, H);
			drm_setcrtc(front);
		} else {
			flip_pending = 1;
			front = back;
		}
	}
	if (!can_flip) {
		struct drm_mode_fb_dirty_cmd d = { .fb_id = bufs[front].fb };

		dio(DRM_IOCTL_MODE_DIRTYFB, &d);
	}
}

/* ---- the backlight -------------------------------------------------------------- */

static char bl_path[512];
static int bl_max, bl_orig = -1, bl_on, bl_now = -1;

static void bl_find(void)
{
	char d[256], p[512], s[32];
	DIR *dir;
	struct dirent *e;

	snprintf(d, sizeof(d), "%s/sys/class/backlight", root);
	dir = opendir(d);
	while (dir && (e = readdir(dir))) {
		if (e->d_name[0] == '.')
			continue;
		snprintf(p, sizeof(p), "%s/%s/max_brightness", d, e->d_name);
		if (read_file(p, s, sizeof(s)) <= 0 || atoi(s) <= 0)
			continue;
		bl_max = atoi(s);
		snprintf(bl_path, sizeof(bl_path), "%s/%s/brightness", d, e->d_name);
		if (read_file(bl_path, s, sizeof(s)) > 0)
			bl_orig = atoi(s);
		break;
	}
	if (dir)
		closedir(dir);
	if (sim && !bl_max)
		bl_max = 1555;
	/* LK's level, kept between a seventh and a half of the range */
	bl_on = bl_orig > 0 ? bl_orig : bl_max * 35 / 100;
	if (bl_on > bl_max / 2)
		bl_on = bl_max / 2;
	if (bl_on < bl_max / 7)
		bl_on = bl_max / 7;
}

/* f: 0..1 of the "on" level, perceptually (squared) */
static void bl_set(float f)
{
	int v = (int)(bl_on * f * f + 0.5f);
	char s[16];

	if (f > 0 && v < 1)
		v = 1;
	if (v == bl_now)
		return;
	bl_now = v;
	sim_bl = bl_on ? (float)v / bl_on : 1;
	if (sim || !bl_path[0])
		return;
	snprintf(s, sizeof(s), "%d", v);
	write_file(bl_path, s);
}

static void bl_restore(void)
{
	char s[16];

	if (sim || !bl_path[0])
		return;
	snprintf(s, sizeof(s), "%d", bl_orig > 0 ? bl_orig : bl_on);
	write_file(bl_path, s);
}

/* ---- keys and uevents --------------------------------------------------------------- */

#define MAX_KEYS 8
static int keyfd[MAX_KEYS], nkeys;
static int uevfd = -1;

static int has_bit(const unsigned long *bits, int b)
{
	return bits[b / (8 * sizeof(long))] >> (b % (8 * sizeof(long))) & 1;
}

static int keys_open(int *power_down)
{
	char path[32];

	for (int i = 0; i < 32 && nkeys < MAX_KEYS; i++) {
		unsigned long bits[KEY_CNT / (8 * sizeof(long)) + 1] = { 0 };
		unsigned long st[KEY_CNT / (8 * sizeof(long)) + 1] = { 0 };
		int fd;

		snprintf(path, sizeof(path), "/dev/input/event%d", i);
		fd = open(path, O_RDONLY | O_NONBLOCK | O_CLOEXEC);
		if (fd < 0)
			continue;
		if (ioctl(fd, EVIOCGBIT(EV_KEY, sizeof(bits)), bits) < 0 ||
		    !(has_bit(bits, KEY_POWER) || has_bit(bits, KEY_VOLUMEUP) ||
		      has_bit(bits, KEY_VOLUMEDOWN))) {
			close(fd);
			continue;
		}
		if (has_bit(bits, KEY_POWER) && ioctl(fd, EVIOCGKEY(sizeof(st)), st) >= 0 &&
		    has_bit(st, KEY_POWER))
			*power_down = 1;
		keyfd[nkeys++] = fd;
	}
	return nkeys;
}

static void uevent_open(void)
{
	struct sockaddr_nl a = { .nl_family = AF_NETLINK, .nl_groups = 1 };

	uevfd = socket(AF_NETLINK, SOCK_DGRAM | SOCK_CLOEXEC | SOCK_NONBLOCK, NETLINK_KOBJECT_UEVENT);
	if (uevfd >= 0 && bind(uevfd, (struct sockaddr *)&a, sizeof(a))) {
		close(uevfd);
		uevfd = -1;
	}
}

/* ---- the accelerometer --------------------------------------------------------------- */

enum { ACC_OFF, ACC_FAST, ACC_SLOW };

struct acc_sample {
	long long t;		/* ms, when it was read */
	float g[3];		/* gravity, g: through the mount matrix */
	int z;			/* g[2] is new (else the last one's) */
};

static int acc_mode = ACC_OFF;	/* what the main loop wants: the screen on, off */
static int acc_in[2] = { -1, -1 }, acc_ctl[2] = { -1, -1 };

/*
 * The sensor's frame, through the kernel's mount matrix (the board's DT):
 * x to the right, y up the screen, z out of it, and the signs
 * iio-sensor-proxy takes (it turns the screen by them): upright gives
 * y < 0, the left edge up x > 0, lying face up z > 0. So x and y point
 * where gravity pulls, in the screen's plane.
 */
struct acc_dev {
	char dir[300];
	int fd[3];
	float m[9];	/* the mount matrix, by rows */
	float k;	/* a count, in g */
	int need;	/* the chip's axes that x and y take, a mask */
};

static int acc_find(struct acc_dev *a)
{
	char d[256], p[600], s[64];
	DIR *dir;
	struct dirent *e;
	int found = 0;

	snprintf(d, sizeof(d), "%s/sys/bus/iio/devices", root);
	dir = opendir(d);
	while (dir && !found && (e = readdir(dir))) {
		if (strncmp(e->d_name, "iio:device", 10))
			continue;
		snprintf(p, sizeof(p), "%s/%s/name", d, e->d_name);
		if (read_file(p, s, sizeof(s)) > 0 && !strcmp(s, ACC_NAME)) {
			snprintf(a->dir, sizeof(a->dir), "%s/%s", d, e->d_name);
			found = 1;
		}
	}
	if (dir)
		closedir(dir);
	return found ? 0 : -1;
}

static int acc_setup(struct acc_dev *a)
{
	static const float board[9] = { 0, 1, 0, 1, 0, 0, 0, 0, 1 };
	static const char *const mm[] = { "mount_matrix", "in_accel_mount_matrix", "in_mount_matrix" };
	char p[400], s[128];
	float m[9];

	/* one-shot reads wait two periods: 10 ms at 200 Hz, not the 200 ms of 10 Hz */
	snprintf(p, sizeof(p), "%s/sampling_frequency", a->dir);
	write_file(p, ACC_RATE);
	snprintf(p, sizeof(p), "%s/in_accel_scale", a->dir);
	a->k = read_file(p, s, sizeof(s)) > 0 ? strtof(s, NULL) / 9.80665f : 0;
	if (!(a->k > 0 && a->k < 0.01f))
		a->k = 1 / 16400.0f;
	memcpy(a->m, board, sizeof(board));
	for (int i = 0; i < 3; i++) {
		snprintf(p, sizeof(p), "%s/%s", a->dir, mm[i]);
		if (read_file(p, s, sizeof(s)) > 0 &&
		    sscanf(s, "%f, %f, %f; %f, %f, %f; %f, %f, %f", &m[0], &m[1], &m[2], &m[3], &m[4], &m[5],
			   &m[6], &m[7], &m[8]) == 9) {
			memcpy(a->m, m, sizeof(m));
			break;
		}
	}
	a->need = 0;
	for (int c = 0; c < 3; c++)
		if (a->m[c] != 0 || a->m[3 + c] != 0)
			a->need |= 1 << c;
	for (int i = 0; i < 3; i++) {
		snprintf(p, sizeof(p), "%s/in_accel_%c_raw", a->dir, 'x' + i);
		a->fd[i] = open(p, O_RDONLY | O_CLOEXEC);
		if (a->fd[i] < 0)
			return -1;
	}
	return 0;
}

/* one axis: the driver powers the chip up, waits, reads, powers it down */
static int acc_read(int fd, float *v)
{
	char s[32];
	ssize_t n = pread(fd, s, sizeof(s) - 1, 0);

	if (n <= 0)
		return -1;
	s[n] = 0;
	*v = strtol(s, NULL, 10);
	return 0;
}

static void *acc_thread(void *arg)
{
	static const char *const what[] = { "", "screen on", "screen off" };
	struct acc_dev a;
	struct acc_sample out;
	long long t0 = now_ms();
	float raw[3] = { 0, 0, 0 };
	unsigned int cyc = 3;	/* the first read takes all three */
	int fails = 0;
	struct {
		int n, said;
		long long ms, cpu_us;
	} use[3] = { { 0 } };

	(void)arg;
	while (acc_find(&a)) {
		if (now_ms() - t0 >= ACC_WAIT_MS) {
			logm("no accelerometer (%s) in %d ms: the liquid stays level", ACC_NAME, ACC_WAIT_MS);
			return NULL;
		}
		usleep(100000);
	}
	if (acc_setup(&a)) {
		logm("accelerometer %s: cannot open its axes (%d): the liquid stays level", a.dir, errno);
		return NULL;
	}
	logm("accelerometer %s after %lld ms: %s Hz, %.3g g per count, matrix %g,%g,%g; %g,%g,%g; %g,%g,%g",
	     a.dir, now_ms() - t0, ACC_RATE, a.k, a.m[0], a.m[1], a.m[2], a.m[3], a.m[4], a.m[5], a.m[6],
	     a.m[7], a.m[8]);
	for (;;) {
		int mode = __atomic_load_n(&acc_mode, __ATOMIC_RELAXED), axes, ok = 1;
		struct timespec c0, c1;
		long long w0;

		if (mode != ACC_FAST) {
			struct pollfd p = { .fd = acc_ctl[0], .events = POLLIN };
			char b[16];

			/* off: until told; the screen off: a pause, or a change */
			if (poll(&p, 1, mode == ACC_OFF ? -1 : ACC_SLOW_MS) > 0) {
				while (read(acc_ctl[0], b, sizeof(b)) > 0)
					;
				continue;
			}
		}
		/* the screen on: x and y each time, z every fourth (lying flat, a lift) */
		axes = mode == ACC_FAST && cyc % 4 != 3 ? a.need : 7;
		cyc++;
		w0 = now_ms();
		clock_gettime(CLOCK_THREAD_CPUTIME_ID, &c0);
		for (int i = 0; i < 3; i++)
			if (axes >> i & 1)
				ok &= !acc_read(a.fd[i], &raw[i]);
		clock_gettime(CLOCK_THREAD_CPUTIME_ID, &c1);
		if (!ok) {
			if (++fails == 20) {
				logm("accelerometer: reads fail (%d), stopped: the liquid stays as it is", errno);
				return NULL;
			}
			usleep(50000);
			continue;
		}
		fails = 0;
		out.t = now_ms();
		for (int r = 0; r < 3; r++)
			out.g[r] = (a.m[3 * r] * raw[0] + a.m[3 * r + 1] * raw[1] + a.m[3 * r + 2] * raw[2]) * a.k;
		out.z = axes == 7;
		if (write(acc_in[1], &out, sizeof(out)) < 0) {
			/* the main loop is behind: this one is dropped */
		}
		/* what it costs: said once for each mode, from its first 50 reads */
		if (mode == ACC_FAST && cyc < 8)
			continue;
		use[mode].n++;
		use[mode].ms += out.t - w0;
		use[mode].cpu_us += (c1.tv_sec - c0.tv_sec) * 1000000LL + (c1.tv_nsec - c0.tv_nsec) / 1000;
		if (use[mode].n == 50 && !use[mode].said) {
			use[mode].said = 1;
			logm("accelerometer, %s: %d reads, %lld ms each, CPU %lld us each", what[mode],
			     use[mode].n, use[mode].ms / use[mode].n, use[mode].cpu_us / use[mode].n);
		}
	}
	return NULL;
}

/* ---- the simulation's sensor: the script's gravity, at the reader's pace ---- */

static float (*sim_acc)[4];	/* t, x, y, z */
static int sim_acc_n;
static struct {
	long long avail, start, next;
	unsigned int cyc;
	float g[3];
} sa = { -1, 0, LLONG_MAX, 3, { 0, 0, 0 } };

static void sim_acc_at(long long t, int axis, float *v)
{
	int i = 0;

	while (i + 1 < sim_acc_n && sim_acc[i + 1][0] <= t)
		i++;
	if (i + 1 < sim_acc_n && t > sim_acc[i][0]) {
		float f = (t - sim_acc[i][0]) / (sim_acc[i + 1][0] - sim_acc[i][0]);

		*v = sim_acc[i][1 + axis] + (sim_acc[i + 1][1 + axis] - sim_acc[i][1 + axis]) * f;
	} else {
		*v = sim_acc[i][1 + axis];
	}
}

static void sim_acc_plan(void)
{
	long long s = sa.start > sa.avail ? sa.start : sa.avail;
	int n = acc_mode == ACC_FAST && sa.cyc % 4 != 3 ? 2 : 3;

	if (sa.avail < 0 || acc_mode == ACC_OFF) {
		sa.next = LLONG_MAX;
		return;
	}
	sa.next = s + (acc_mode == ACC_SLOW ? ACC_SLOW_MS : 0) + n * ACC_AXIS_MS;
}

static void sim_acc_start(void)
{
	if (!sim_acc_n) {
		logm("(simulation) no accelerometer: the liquid stays level");
		return;
	}
	/* the reader looks every 100 ms */
	sa.avail = ((long long)sim_acc[0][0] + 99) / 100 * 100;
	if (sa.avail > ACC_WAIT_MS) {
		logm("(simulation) the accelerometer comes too late: the liquid stays level");
		sa.avail = -1;
		return;
	}
	sa.start = 0;
	sim_acc_plan();
}

static int sim_acc_take(struct acc_sample *o)
{
	long long s = sa.next - (acc_mode == ACC_FAST && sa.cyc % 4 != 3 ? 2 : 3) * ACC_AXIS_MS;
	int n = acc_mode == ACC_FAST && sa.cyc % 4 != 3 ? 2 : 3;

	for (int i = 0; i < n; i++)
		sim_acc_at(s + (i + 1) * ACC_AXIS_MS, i, &sa.g[i]);
	o->t = sa.next;
	memcpy(o->g, sa.g, sizeof(o->g));
	o->z = n == 3;
	sa.cyc++;
	sa.start = sa.next;
	sim_acc_plan();
	return 1;
}

static void acc_start(void)
{
	pthread_attr_t at;
	pthread_t th;

	if (sim) {
		sim_acc_start();
		return;
	}
	if (pipe2(acc_in, O_CLOEXEC | O_NONBLOCK) || pipe2(acc_ctl, O_CLOEXEC | O_NONBLOCK)) {
		logm("accelerometer: no pipe (%d)", errno);
		acc_in[0] = -1;
		return;
	}
	pthread_attr_init(&at);
	pthread_attr_setstacksize(&at, 128 * 1024);
	pthread_attr_setdetachstate(&at, PTHREAD_CREATE_DETACHED);
	if (pthread_create(&th, &at, acc_thread, NULL)) {
		logm("accelerometer: no thread");
		close(acc_in[0]);
		acc_in[0] = -1;
	}
	pthread_attr_destroy(&at);
}

static void acc_set_mode(int m, long long t)
{
	if (m == acc_mode)
		return;
	__atomic_store_n(&acc_mode, m, __ATOMIC_RELAXED);
	if (sim) {
		sa.start = t;
		sim_acc_plan();
	} else if (acc_ctl[1] >= 0 && write(acc_ctl[1], "m", 1) < 0) {
		/* full: the thread has a change to look at already */
	}
}

/* what the samples say, in the main loop */
static struct {
	int have, lifts;
	float g[3];		/* the last */
	float rest[3];		/* where it rests: a slow average */
	long long last_t, lift_t;
	float tgt;		/* the surface's angle, unwrapped */
} acc;

/* returns 1 for a lift (or a move with the screen on) */
static int acc_feed(const struct acc_sample *s)
{
	float g[3] = { s->g[0], s->g[1], s->g[2] };
	float m, n, d, dr, k;
	int lift = 0;

	if (!s->z)
		g[2] = acc.g[2];
	n = sqrtf(g[0] * g[0] + g[1] * g[1] + g[2] * g[2]);
	if (n < 0.2f || n > 4)
		return 0;	/* not gravity: a bad read */
	m = hypotf(g[0], g[1]);
	/*
	 * The surface: square to gravity's part in the screen's plane. Near
	 * flat that part is small and its direction noisy: it moves the target
	 * only a little (from the first sample, fully)
	 */
	if (m > FLAT_G)
		acc.tgt += remainderf(atan2f(g[0], -g[1]) - acc.tgt, 2 * (float)M_PI) *
			   (acc.have ? clampf((m - FLAT_G) / 0.3f, 0, 1) : 1);
	sc.tilt_k = clampf((m - FLAT_G) / (1 - FLAT_G), 0, 1.3f);
	if (fabsf(acc.tgt) > 4 * (float)M_PI) {
		float w = 2 * (float)M_PI * rintf(acc.tgt / (2 * (float)M_PI));

		acc.tgt -= w;
		sc.tilt.x -= w;
	}
	sc.tilt.target = acc.tgt;
	if (!acc.have++) {
		memcpy(acc.rest, g, sizeof(g));
		/* during the pop-in it simply lies so; later it sloshes over */
		if (s->t / 1000.0f - sc.shown_t < 0.4f) {
			sc.tilt.x = acc.tgt;
			sc.tilt.v = 0;
		}
		logm("accelerometer: %.2f %.2f %.2f g, the surface at %.0f degrees", g[0], g[1], g[2],
		     acc.tgt * 180 / (float)M_PI);
	} else {
		/* a shake: a jump in the screen's plane between two samples whips the waves up */
		d = hypotf(g[0] - acc.g[0], g[1] - acc.g[1]);
		if (d > SHAKE_G)
			sc.kick = clampf(sc.kick + (d - SHAKE_G) * 30 * U, 0, 46 * U);
		/* a lift: gravity well away from where it rested */
		dr = sqrtf((g[0] - acc.rest[0]) * (g[0] - acc.rest[0]) +
			   (g[1] - acc.rest[1]) * (g[1] - acc.rest[1]) +
			   (g[2] - acc.rest[2]) * (g[2] - acc.rest[2]));
		if (dr > LIFT_G && s->t - acc.lift_t >= 1500) {
			acc.lift_t = s->t;
			lift = 1;
		}
		k = 1 - expf(-(s->t - acc.last_t) / 1500.0f);
		for (int i = 0; i < 3; i++)
			acc.rest[i] += (g[i] - acc.rest[i]) * k;
	}
	memcpy(acc.g, g, sizeof(g));
	acc.last_t = s->t;
	return lift;
}

/* ---- the simulation's script ---------------------------------------------------------- */

struct sev {
	long long t;
	char what[16], arg[200];
	int val;
};

static struct sev *sevs;
static int nsev, sev_i;
static long long sim_end = 60000;
static char shot_dir[200] = ".";

static void sim_load(const char *path)
{
	FILE *f = fopen(path, "r");
	char line[300];

	if (!f) {
		perror(path);
		exit(1);
	}
	while (fgets(line, sizeof(line), f)) {
		struct sev e = { 0 };
		char a[40] = "", b[200] = "";
		float g[3];

		if (line[0] == '#' || line[0] == '\n')
			continue;
		if (sscanf(line, "size %d %d", &W, &H) == 2)
			continue;
		if (sscanf(line, "end %lld", &sim_end) == 1)
			continue;
		if (sscanf(line, "dir %199s", shot_dir) == 1)
			continue;
		/* at MS accel X Y Z: gravity (g) from then on, straight to the next one */
		if (sscanf(line, "at %lld accel %f %f %f", &e.t, &g[0], &g[1], &g[2]) == 4) {
			sim_acc = realloc(sim_acc, sizeof(*sim_acc) * (sim_acc_n + 1));
			sim_acc[sim_acc_n][0] = e.t;
			memcpy(&sim_acc[sim_acc_n++][1], g, sizeof(g));
			continue;
		}
		/* at MS key power|volup 1|0 ; at MS set capacity|status|online|health|temp V ;
		 * at MS limit START END | off ; at MS shot FILE.png */
		if (sscanf(line, "at %lld %15s %39s %199s", &e.t, e.what, a, b) < 3)
			continue;
		if (!strcmp(e.what, "shot"))
			snprintf(e.arg, sizeof(e.arg), "%s", a);
		else {
			snprintf(e.arg, sizeof(e.arg), "%s", a);
			e.val = atoi(b);
			if (!strcmp(a, "status"))
				e.val = !strcmp(b, "Charging") ? ST_CHARGING : !strcmp(b, "Full") ? ST_FULL :
					!strcmp(b, "Not") ? ST_NOT_CHARGING : ST_DISCHARGING;
			if (!strcmp(a, "health"))
				e.val = !strcmp(b, "Overheat") ? H_HOT : !strcmp(b, "Cold") ? H_COLD : H_GOOD;
		}
		sevs = realloc(sevs, sizeof(*sevs) * (nsev + 1));
		sevs[nsev++] = e;
	}
	fclose(f);
}

/* ---- the program ------------------------------------------------------------------------- */

enum { SCR_ON, SCR_FADING, SCR_OFF };

static struct {
	int screen;
	long long on_t, on_until, fade_t;
	long long held;		/* the power key down since, 0 up */
	long long unplug_t;	/* VBUS gone since, 0 there */
	long long unplug_shown;	/* the message since */
	long long next_read, next_frame;
	int boot;
	struct batt b;
} st;

static void show(long long t)
{
	if (st.screen == SCR_OFF) {
		drm_dpms(1);
		orb_only = 0;
		scene_show(t / 1000.0f);
		/* the liquid already lies as the phone does */
		sc.tilt.x = sc.tilt.target;
		sc.tilt.v = 0;
		st.on_t = t;
		if (sim)
			sim_dark = 0;
	} else if (st.screen == SCR_FADING) {
		/* fading out: back up from where it is */
		st.on_t = t - FADE_IN_MS / 2;
		sc.kick += 8 * U;
	}
	st.screen = SCR_ON;
	st.on_until = t + ON_MS;
}

static void key(int code, int value, long long t)
{
	if (value == 1) {
		show(t);
		if (code == KEY_POWER) {
			st.held = t;
			sc.jelly.target = 0.93f;
		}
	} else if (value == 0 && code == KEY_POWER && st.held) {
		st.held = 0;
		sc.jelly.target = 1;
		sc.ring = 0;
		sc.kick += 10 * U;
	}
}

/*
 * The SM5714 driver's charge limit, for the simulation: once the script
 * sets a limit ("at MS limit 75 80"), the status follows the capacity as
 * the driver's does: held from the end, charging again below the start.
 * Off ("at MS limit off"): charging to 100 % again.
 */
static int sim_limit_on, sim_hold;

static void sim_follow_limit(void)
{
	struct batt *b = &sim_batt;

	if (!sim_limit_on)
		return;
	if (!sim_hold && b->lim && b->cap >= b->lim) {
		sim_hold = 1;
		logm("(simulation) the driver: at %d %% the charge limit (%d %%) holds", b->cap, b->lim);
	} else if (sim_hold && (!b->lim || b->cap < b->lim_from)) {
		sim_hold = 0;
		logm("(simulation) the driver: at %d %% charging again", b->cap);
	}
	if (b->online == 1 && b->health == H_GOOD && b->cap < 100)
		b->status = sim_hold ? ST_NOT_CHARGING : ST_CHARGING;
}

static void handle_sim_event(struct sev *e, long long t)
{
	if (!strcmp(e->what, "key")) {
		logm("key %s %d", e->arg, e->val);
		key(!strcmp(e->arg, "power") ? KEY_POWER : KEY_VOLUMEUP, e->val, t);
	} else if (!strcmp(e->what, "set")) {
		if (!strcmp(e->arg, "capacity"))
			sim_batt.cap = e->val;
		else if (!strcmp(e->arg, "status"))
			sim_batt.status = e->val;
		else if (!strcmp(e->arg, "online"))
			sim_batt.online = e->val;
		else if (!strcmp(e->arg, "health"))
			sim_batt.health = e->val;
		else if (!strcmp(e->arg, "temp"))
			sim_batt.temp = e->val;
		if (strcmp(e->arg, "status"))
			sim_follow_limit();
		st.next_read = t;	/* as a uevent */
	} else if (!strcmp(e->what, "limit")) {
		/* as the init writes the thresholds: start end, or off */
		if (!strcmp(e->arg, "off"))
			set_limit(&sim_batt, 0, 100);
		else
			set_limit(&sim_batt, atoi(e->arg), e->val);
		logm("(simulation) thresholds %s %d", e->arg, !strcmp(e->arg, "off") ? 100 : e->val);
		sim_limit_on = 1;
		sim_follow_limit();
		st.next_read = t;	/* the battery's uevent */
	} else if (!strcmp(e->what, "shot")) {
		char p[420];

		scene_advance(t / 1000.0f);
		if (st.screen != SCR_OFF)
			render_frame();
		snprintf(p, sizeof(p), "%s/%s", shot_dir, e->arg);
		write_png(p);
		logm("shot %s (backlight %.0f%%%s, surface %.1f to %.1f degrees, waves %.0f)", e->arg,
		     sim_bl * 100, sim_dark ? ", panel off" : "", sc.tilt.x * 180 / (float)M_PI,
		     sc.tilt.target * 180 / (float)M_PI, sc.kick / U);
	}
}

static void acc_sample(const struct acc_sample *s, long long t)
{
	if (!acc_feed(s) || st.boot || st.unplug_shown)
		return;
	/* a lift shows the screen as a key does; moving it keeps it on */
	if (st.screen == SCR_OFF) {
		acc.lifts++;
		logm("lifted: the screen on");
	}
	show(t);
}

/* wait until `until` (ms) or an event; handles keys, uevents, flips, samples */
static void wait_events(long long until)
{
	struct pollfd p[MAX_KEYS + 3];
	int n = 0, ms;
	long long t;

	if (sim) {
		long long te = sev_i < nsev ? sevs[sev_i].t : LLONG_MAX;
		long long tn = te < sa.next ? te : sa.next;

		if (tn <= until) {
			sim_now = tn > sim_now ? tn : sim_now;
			if (sa.next <= sim_now) {
				struct acc_sample a;

				sim_acc_take(&a);
				acc_sample(&a, sim_now);
			}
			while (sev_i < nsev && sevs[sev_i].t <= sim_now)
				handle_sim_event(&sevs[sev_i++], sim_now);
		} else if (until > sim_now) {
			sim_now = until;
		}
		flip_pending = 0;
		return;
	}
	for (int i = 0; i < nkeys; i++)
		p[n++] = (struct pollfd){ .fd = keyfd[i], .events = POLLIN };
	if (uevfd >= 0)
		p[n++] = (struct pollfd){ .fd = uevfd, .events = POLLIN };
	if (dfd >= 0 && flip_pending)
		p[n++] = (struct pollfd){ .fd = dfd, .events = POLLIN };
	if (acc_in[0] >= 0)
		p[n++] = (struct pollfd){ .fd = acc_in[0], .events = POLLIN };
	t = now_ms();
	ms = until > t ? (int)(until - t) : 0;
	if (poll(p, n, ms) <= 0)
		return;
	t = now_ms();
	for (int i = 0; i < n; i++) {
		if (!(p[i].revents & POLLIN))
			continue;
		if (p[i].fd == uevfd) {
			char buf[2048];
			ssize_t r;

			while ((r = recv(uevfd, buf, sizeof(buf) - 1, 0)) > 0) {
				buf[r] = 0;
				for (char *s = buf; s < buf + r; s += strlen(s) + 1)
					if (!strcmp(s, "SUBSYSTEM=power_supply"))
						st.next_read = t;
			}
		} else if (p[i].fd == dfd) {
			char buf[256];

			if (read(dfd, buf, sizeof(buf)) > 0)
				flip_pending = 0;
		} else if (p[i].fd == acc_in[0]) {
			struct acc_sample a;

			while (read(acc_in[0], &a, sizeof(a)) == sizeof(a))
				acc_sample(&a, t);
		} else {
			struct input_event ev;

			while (read(p[i].fd, &ev, sizeof(ev)) == sizeof(ev))
				if (ev.type == EV_KEY &&
				    (ev.code == KEY_POWER || ev.code == KEY_VOLUMEUP ||
				     ev.code == KEY_VOLUMEDOWN) && ev.value != 2)
					key(ev.code, ev.value, t);
		}
	}
}

static void power_off(void)
{
	logm("charger unplugged: powering off");
	bl_set(0);
	drm_dpms(0);
	if (sim) {
		logm("(simulation) power off");
		exit(3);
	}
	if (getenv("A13CH_DRYRUN")) {
		/* a try from a running Ubuntu: never cut the power under its root */
		logm("(dry run) would power off now");
		exit(5);
	}
	sync();
	reboot(RB_POWER_OFF);
	/* not reached; if it is, the init boots */
	exit(4);
}

int main(int argc, char **argv)
{
	int tty = -1, power_down = 0;
	enum vmode last_mode = V_N;
	int last_cap = -2;
	int last_lim = -1, last_lim_from = -1;
	char line[64];

	(void)argc;
	(void)argv;
	if (getenv("A13CH_ROOT"))
		root = getenv("A13CH_ROOT");
	if (getenv("A13CH_SIM")) {
		sim = 1;
		W = 1080;
		H = 2408;
		sim_load(getenv("A13CH_SIM"));
		shadow = calloc((size_t)W * H, 4);
	} else {
		kmsg = open("/dev/kmsg", O_WRONLY | O_CLOEXEC);
		if (drm_init()) {
			logm("no display: booting");
			return 2;
		}
		shadow = calloc((size_t)W * H, 4);
		if (!shadow)
			return 2;
		tty = open("/dev/tty0", O_RDWR | O_CLOEXEC);
		/* the console stops drawing over the picture */
		if (tty >= 0)
			ioctl(tty, KDSETMODE, KD_GRAPHICS);
		if (!keys_open(&power_down))
			logm("no keys found: unplugging powers off, nothing boots");
		uevent_open();
	}
	t_start = now_ms();
	find_supplies();
	bl_find();
	layout();
	glow_init();
	acc_start();
	lang_check(t_start);
	read_batt(&st.b);
	logm("battery %d%%, status %d, health %d, VBUS %d, %d.%d C (%s, %s)", st.b.cap, st.b.status,
	     st.b.health, st.b.online, st.b.temp / 10, abs(st.b.temp % 10),
	     bat_dir[0] ? bat_dir : "no battery", chg_dir[0] ? chg_dir : "no charger");
	sc.cap = st.b.cap;
	sc.mode = sc.from = vmode_of(&st.b, 0);
	sc.mode_t = -10;
	status_line(sc.status, sizeof(sc.status), sc.mode, &st.b);
	st.screen = SCR_OFF;
	show(t_start);
	if (power_down)
		key(KEY_POWER, 1, t_start);
	st.next_read = t_start + REFRESH_ON_MS;
	st.next_frame = t_start;

	for (;;) {
		long long t = now_ms(), until;
		enum vmode m;

		/* the battery */
		if (t >= st.next_read) {
			lang_check(t);
			read_batt(&st.b);
			st.next_read = t + (st.screen == SCR_OFF ? REFRESH_OFF_MS : REFRESH_ON_MS);
			if (st.b.online == 0 && t - t_start >= GRACE_MS) {
				if (!st.unplug_t)
					st.unplug_t = t;
			} else if (st.b.online != 0 && st.unplug_t) {
				if (st.unplug_shown)
					logm("charger back");
				st.unplug_t = st.unplug_shown = 0;
			}
			if (st.unplug_t && !st.unplug_shown)
				st.next_read = st.unplug_t + UNPLUG_MS < st.next_read ?
					       st.unplug_t + UNPLUG_MS : st.next_read;
			if (st.unplug_shown && st.next_read > t + 500)
				st.next_read = t + 500;
		}
		if (st.unplug_t && !st.unplug_shown && t - st.unplug_t >= UNPLUG_MS) {
			st.unplug_shown = t;
			logm("no VBUS for %d ms", UNPLUG_MS);
			show(t);
		}
		if (st.unplug_shown && t - st.unplug_shown >= UNPLUG_SHOW_MS + FADE_OUT_MS)
			power_off();

		/* the power key held: boot */
		if (st.held && !st.unplug_shown) {
			sc.ring = clampf((t - st.held) / (float)HOLD_MS, 0, 1);
			if (t - st.held >= HOLD_MS && !st.boot) {
				st.boot = 1;
				logm("power key held: booting Ubuntu");
				scene_set_mode(V_BOOT, t / 1000.0f);
				sc.jelly.target = 1;
				st.fade_t = t;
			}
		}

		m = st.boot ? V_BOOT : vmode_of(&st.b, st.unplug_shown != 0);
		if (st.b.lim != last_lim || st.b.lim_from != last_lim_from) {
			if (st.b.lim)
				logm("charge limit: %d %%, charging again below %d %%", st.b.lim,
				     st.b.lim_from);
			else
				logm("no charge limit");
			last_lim = st.b.lim;
			last_lim_from = st.b.lim_from;
		}
		status_line(line, sizeof(line), m, &st.b);
		if (m != last_mode || st.b.cap != last_cap || strcmp(line, sc.status)) {
			if (last_mode != V_N && (m != last_mode || strcmp(line, sc.status)))
				logm("now %s (%d%%)", line, st.b.cap);
			scene_set_mode(m, t / 1000.0f);
			scene_set_status(line, t / 1000.0f);
			scene_set_cap(st.b.cap, t / 1000.0f);
			last_mode = m;
			last_cap = st.b.cap;
		}

		/* the screen's timers and the backlight */
		if (st.boot) {
			if (t - st.fade_t >= 450) {
				/* black, the backlight as LK left it, the console back */
				memset(shadow, 0, (size_t)W * H * 4);
				if (dfd >= 0) {
					while (flip_pending)
						wait_events(now_ms() + 100);
					memset(bufs[front].map, 0, bufs[front].size);
				}
				bl_restore();
				if (tty >= 0)
					ioctl(tty, KDSETMODE, KD_TEXT);
				logm("accelerometer: %d samples, %d lifts", acc.have, acc.lifts);
				if (sim)
					logm("(simulation) exit 0: the init boots Ubuntu");
				return 0;
			}
		} else if (st.screen == SCR_ON && t >= st.on_until && !st.held && !st.unplug_shown) {
			st.screen = SCR_FADING;
			st.fade_t = t;
		} else if (st.screen == SCR_FADING && t - st.fade_t >= FADE_OUT_MS) {
			st.screen = SCR_OFF;
			bl_set(0);
			drm_dpms(0);
			if (sim)
				sim_dark = 1;
			logm("screen off");
		}
		if (st.screen != SCR_OFF) {
			float f = clampf((t - st.on_t) / (float)FADE_IN_MS, 0, 1);

			if (st.screen == SCR_FADING)
				f *= 1 - ease_out((t - st.fade_t) / (float)FADE_OUT_MS);
			if (st.unplug_shown && t - st.unplug_shown > UNPLUG_SHOW_MS)
				f *= 1 - ease_out((t - st.unplug_shown - UNPLUG_SHOW_MS) /
						  (float)FADE_OUT_MS);
			if (st.boot)
				f *= 1 - ease_out((t - st.fade_t) / 450.0f);
			bl_set(f);
		}

		/* a frame */
		if (st.screen != SCR_OFF && !flip_pending && t >= st.next_frame) {
			scene_advance(t / 1000.0f);
			render_frame();
			/* calm states need fewer frames */
			st.next_frame = t + 1000 / (sc.mode == V_CHARGING || sc.mode == V_LOW ||
						   st.held || t - st.on_t < 1500 || liquid_moving() ?
						   FPS : FPS / 2);
			if (st.next_frame < now_ms())
				st.next_frame = now_ms();
		}

		/* the sensor: quick while the screen is on, slow (a lift) while off */
		acc_set_mode(st.screen == SCR_OFF ? ACC_SLOW : ACC_FAST, t);

		/* sleep until the next thing to do */
		until = st.next_read;
		if (st.screen != SCR_OFF && st.next_frame < until)
			until = st.next_frame;
		if (st.screen == SCR_ON && st.on_until < until)
			until = st.on_until;
		if (st.held && st.held + HOLD_MS < until)
			until = st.held + HOLD_MS;
		if (sim && t >= sim_end) {
			logm("(simulation) end");
			return 0;
		}
		if (sim && sim_end < until)
			until = sim_end;
		wait_events(until);
	}
}

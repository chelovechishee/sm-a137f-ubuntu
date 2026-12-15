// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * a13-gnssd: the navigation engine (one epoch of measurements to a fix),
 * the simulator used by the tests and --synthetic, and our own state file.
 *
 * State file (/var/lib/a13-gnss/state, 0600, our own text format):
 *   a13-gnss-state 1
 *   saved WEEK TOW
 *   fix X Y Z                       (ECEF m; kept 30 days)
 *   clock DRIFT                     (m/s; kept 1 day)
 *   iono a0..a3 b0..b3              (kept 30 days)
 *   utc a0 a1 tot wnt dtls wnlsf dn dtlsf
 *   eph PRN WEEK IODC IODE URA HEALTH FIT TGD TOC AF0 AF1 AF2 CRS DN M0 CUC E
 *       CUS SQRTA TOE CIC OMG0 CIS I0 CRC W OMGD IDOT   (kept 4 h past TOE)
 *   alm PRN WEEK HEALTH TOA E I OMGD SQRTA OMG0 W M0 AF0 AF1  (kept 60 days)
 * It holds a position: it is never logged and never leaves the phone.
 *
 * Clean-room: written from WRITER-BRIEF.md item 8, SPEC.md 9 and the
 * public IS-GPS-200; our own format.
 */
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include "nav.h"

#define GPS_UNIX0 315964800.0
#define LEAP_DEFAULT 18         /* GPS - UTC since 2017-01-01 (public bulletin) */
#define EPH_KEEP (4 * 3600.0)
#define ALM_KEEP (60 * 86400.0)
#define FIX_KEEP (30 * 86400.0)
#define CLK_KEEP 86400.0

void nav_init(struct nav *nv)
{
	memset(nv, 0, sizeof(*nv));
	navstore_init(&nv->ns);
	nv->ns.utc.dtls = LEAP_DEFAULT;
}

struct gtime unix2gps(double u)
{
	struct gtime t = { 0, 0 };

	return gt_add(t, u - GPS_UNIX0 + LEAP_DEFAULT);
}

int nav_epoch(struct nav *nv, struct gtime trx, const struct obs *o, int n, struct fix *fx)
{
	double init[4] = { 0, 0, 0, 0 };
	int ok;

	if (nv->have_pos)
		memcpy(init, nv->last_pos, sizeof(nv->last_pos));
	nv->epochs++;
	ok = pvt_solve(o, n, trx, &nv->ns, nv->have_pos ? init : NULL, 0, fx);
	if (!ok) {
		memset(fx, 0, sizeof(*fx));
		fx->t = trx;
		return 0;
	}
	nv->fixes++;
	nv->last = *fx;
	nv->have_last = 1;
	memcpy(nv->last_pos, fx->pos, sizeof(nv->last_pos));
	nv->have_pos = 1;
	if (fx->has_vel) {
		nv->drift = fx->drift;
		nv->have_drift = 1;
	}
	return 1;
}

/* ---------------- state file ---------------- */

int state_save(const struct nav *nv, const char *path)
{
	char tmp[600];
	FILE *f;
	int fd, i;
	struct gtime now = unix2gps((double)time(NULL));

	snprintf(tmp, sizeof(tmp), "%s.new", path);
	fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC | O_NOFOLLOW, 0600);
	if (fd < 0)
		return -1;
	if (fchmod(fd, 0600) < 0 || !(f = fdopen(fd, "w"))) {
		close(fd);
		unlink(tmp);
		return -1;
	}
	fprintf(f, "a13-gnss-state 1\nsaved %d %.3f\n", now.week, now.tow);
	if (nv->have_pos)
		fprintf(f, "fix %.4f %.4f %.4f\n", nv->last_pos[0], nv->last_pos[1], nv->last_pos[2]);
	if (nv->have_drift)
		fprintf(f, "clock %.6f\n", nv->drift);
	if (nv->ns.iono.valid)
		fprintf(f, "iono %.17g %.17g %.17g %.17g %.17g %.17g %.17g %.17g\n",
			nv->ns.iono.a[0], nv->ns.iono.a[1], nv->ns.iono.a[2], nv->ns.iono.a[3],
			nv->ns.iono.b[0], nv->ns.iono.b[1], nv->ns.iono.b[2], nv->ns.iono.b[3]);
	if (nv->ns.utc.valid) {
		const struct utcp *u = &nv->ns.utc;

		fprintf(f, "utc %.17g %.17g %d %d %d %d %d %d\n", u->a0, u->a1, u->tot, u->wnt,
			u->dtls, u->wnlsf, u->dn, u->dtlsf);
	}
	for (i = 1; i <= MAX_PRN; i++) {
		const struct eph *e = &nv->ns.eph[i];
		const struct alm *a = &nv->ns.alm[i];

		if (e->valid)
			fprintf(f, "eph %d %d %d %d %d %d %d %.17g %.17g %.17g %.17g %.17g %.17g "
				"%.17g %.17g %.17g %.17g %.17g %.17g %.17g %.17g %.17g %.17g %.17g "
				"%.17g %.17g %.17g %.17g\n", e->prn, e->week, e->iodc, e->iode,
				e->ura, e->health, e->fit, e->tgd, e->toc, e->af0, e->af1, e->af2,
				e->crs, e->dn, e->m0, e->cuc, e->e, e->cus, e->sqrta, e->toe, e->cic,
				e->omg0, e->cis, e->i0, e->crc, e->w, e->omgd, e->idot);
		if (a->valid)
			fprintf(f, "alm %d %d %d %.17g %.17g %.17g %.17g %.17g %.17g %.17g %.17g "
				"%.17g %.17g\n", a->prn, a->week, a->health, a->toa, a->e, a->i,
				a->omgd, a->sqrta, a->omg0, a->w, a->m0, a->af0, a->af1);
	}
	if (fflush(f) || fsync(fd)) {
		fclose(f);
		unlink(tmp);
		return -1;
	}
	fclose(f);
	if (rename(tmp, path)) {
		unlink(tmp);
		return -1;
	}
	return 0;
}

/* What is still fresh at `now` is taken; the rest dropped. Returns the
 * number of ephemerides taken, or -1 without a usable file. */
int state_load(struct nav *nv, const char *path, struct gtime now)
{
	char line[1024];
	struct gtime saved = { 0, 0 };
	int have_saved = 0, neph = 0;
	FILE *f = fopen(path, "re");

	if (!f)
		return -1;
	if (!fgets(line, sizeof(line), f) || strcmp(line, "a13-gnss-state 1\n")) {
		fclose(f);
		return -1;
	}
	while (fgets(line, sizeof(line), f)) {
		double age = have_saved ? gt_diff(now, saved) : 1e30;
		struct eph e;
		struct alm a;
		double v[8];
		int iv[6];

		memset(&e, 0, sizeof(e));
		memset(&a, 0, sizeof(a));
		if (sscanf(line, "saved %d %lf", &saved.week, &saved.tow) == 2) {
			have_saved = 1;
		} else if (sscanf(line, "fix %lf %lf %lf", &v[0], &v[1], &v[2]) == 3) {
			if (age >= -86400 && age < FIX_KEEP) {
				memcpy(nv->last_pos, v, 3 * sizeof(double));
				nv->have_pos = 1;
			}
		} else if (sscanf(line, "clock %lf", &v[0]) == 1) {
			if (age >= -86400 && age < CLK_KEEP) {
				nv->drift = v[0];
				nv->have_drift = 1;
			}
		} else if (sscanf(line, "iono %lf %lf %lf %lf %lf %lf %lf %lf", &v[0], &v[1], &v[2],
				  &v[3], &v[4], &v[5], &v[6], &v[7]) == 8) {
			if (age >= -86400 && age < FIX_KEEP) {
				memcpy(nv->ns.iono.a, v, 4 * sizeof(double));
				memcpy(nv->ns.iono.b, v + 4, 4 * sizeof(double));
				nv->ns.iono.valid = 1;
			}
		} else if (sscanf(line, "utc %lf %lf %d %d %d %d %d %d", &v[0], &v[1], &iv[0], &iv[1],
				  &iv[2], &iv[3], &iv[4], &iv[5]) == 8) {
			struct utcp *u = &nv->ns.utc;

			u->a0 = v[0];
			u->a1 = v[1];
			u->tot = iv[0];
			u->wnt = iv[1];
			u->dtls = iv[2];
			u->wnlsf = iv[3];
			u->dn = iv[4];
			u->dtlsf = iv[5];
			u->valid = 1;
		} else if (sscanf(line, "eph %d %d %d %d %d %d %d %lf %lf %lf %lf %lf %lf %lf %lf %lf "
				  "%lf %lf %lf %lf %lf %lf %lf %lf %lf %lf %lf %lf",
				  &e.prn, &e.week, &e.iodc, &e.iode, &e.ura, &e.health, &e.fit, &e.tgd,
				  &e.toc, &e.af0, &e.af1, &e.af2, &e.crs, &e.dn, &e.m0, &e.cuc, &e.e,
				  &e.cus, &e.sqrta, &e.toe, &e.cic, &e.omg0, &e.cis, &e.i0, &e.crc,
				  &e.w, &e.omgd, &e.idot) == 28) {
			struct gtime toe = { e.week, e.toe };

			if (e.prn >= 1 && e.prn <= MAX_PRN && fabs(gt_diff(now, toe)) < EPH_KEEP) {
				e.valid = 1;
				nv->ns.eph[e.prn] = e;
				if (e.week > nv->ns.last_week)
					nv->ns.last_week = e.week;
				neph++;
			}
		} else if (sscanf(line, "alm %d %d %d %lf %lf %lf %lf %lf %lf %lf %lf %lf %lf",
				  &a.prn, &a.week, &a.health, &a.toa, &a.e, &a.i, &a.omgd, &a.sqrta,
				  &a.omg0, &a.w, &a.m0, &a.af0, &a.af1) == 13) {
			struct gtime toa = { a.week, a.toa };

			if (a.prn >= 1 && a.prn <= MAX_PRN && fabs(gt_diff(now, toa)) < ALM_KEEP) {
				a.valid = 1;
				nv->ns.alm[a.prn] = a;
			}
		}
	}
	fclose(f);
	return neph;
}

/* ---------------- simulator ---------------- */

static double urand(struct sim *s)
{
	s->rng ^= s->rng << 13;
	s->rng ^= s->rng >> 17;
	s->rng ^= s->rng << 5;
	return (s->rng + 0.5) / 4294967296.0;
}

static double grand(struct sim *s)
{
	return sqrt(-2 * log(urand(s))) * cos(2 * M_PI * urand(s));
}

/* A made-up 24-satellite constellation (6 planes x 4, 55 degrees) with
 * broadcast-like parameters, quantized through our own LNAV encoder and
 * decoder so that the truth is exactly what a receiver would decode. */
void sim_init(struct sim *s, const double llh[3], struct gtime t0, uint32_t seed)
{
	struct navstore ns;
	uint32_t raw[3][10], d[10], r4[10];
	double toe = floor(t0.tow / 16.0) * 16.0;
	int p, k;

	memset(s, 0, sizeof(*s));
	s->rng = seed ? seed : 1;
	memcpy(s->llh, llh, sizeof(s->llh));
	llh2ecef(llh, s->r);
	s->bias = 12345.678;
	s->drift = 31.4;
	navstore_init(&ns);
	ns.last_week = t0.week;
	for (p = 0; p < 6; p++)
		for (k = 0; k < 4; k++) {
			int prn = p * 4 + k + 1, j;
			struct eph e = { 0 };

			e.valid = 1;
			e.prn = prn;
			e.week = t0.week;
			e.iode = e.iodc = (prn * 7) & 0xff;
			e.toe = e.toc = toe;
			e.sqrta = 5153.6 + 0.3 * k;
			e.e = 0.004 + 0.002 * ((p + k) % 5);
			e.i0 = (55.0 + 0.4 * k - 0.3 * p) * M_PI / 180;
			e.omg0 = (p * 60.0 + 7.0) * M_PI / 180 - M_PI;
			e.m0 = (k * 90.0 + p * 15.0) * M_PI / 180 - M_PI;
			e.w = (0.5 + 0.1 * p) - 0.2 * k;
			e.dn = 4.5e-9;
			e.omgd = -8.0e-9;
			e.idot = 2.0e-10 * (k - 1.5);
			e.crs = 40.0 - 10 * k;
			e.crc = 220.0 + 5 * p;
			e.cuc = 1.2e-6;
			e.cus = 6.5e-6;
			e.cic = 1.0e-7;
			e.cis = -1.5e-7;
			e.af0 = 1.0e-5 * (prn - 12);
			e.af1 = 1.0e-12 * (k - 2);
			e.tgd = -5.0e-9;
			lnav_encode_eph(&e, (uint32_t)(t0.tow / 6) + 1, raw);
			for (j = 0; j < 3; j++)
				if (lnav_subframe_data(raw[j], d) == 0)
					lnav_decode(&ns, prn, d);
			s->eph[prn] = ns.eph[prn];
		}
	s->iono.valid = 1;
	s->iono.a[0] = 1.1176e-8;
	s->iono.a[1] = 7.4506e-9;
	s->iono.a[2] = -5.9605e-8;
	s->iono.a[3] = -5.9605e-8;
	s->iono.b[0] = 90112;
	s->iono.b[1] = 0;
	s->iono.b[2] = -196608;
	s->iono.b[3] = -65536;
	s->utc.valid = 1;
	s->utc.dtls = LEAP_DEFAULT;
	s->utc.dtlsf = LEAP_DEFAULT;
	s->utc.wnt = t0.week & 0xff;
	s->utc.wnlsf = t0.week & 0xff;
	s->utc.dn = 1;
	lnav_encode_iono(&s->iono, &s->utc, (uint32_t)(t0.tow / 6) + 4, r4);
	if (lnav_subframe_data(r4, d) == 0 && lnav_decode(&ns, 1, d) == 4) {
		s->iono = ns.iono;
		s->utc = ns.utc;
	}
}

/* Observations at true time t (the clock bias grows with the drift from
 * the simulator's toe); their count; trx = the receiver's time tag. */
int sim_epoch(struct sim *s, struct gtime t, struct obs *o, int max, struct gtime *trx)
{
	struct gtime t0 = { s->eph[1].week, s->eph[1].toe };
	double dt = gt_diff(t, t0), b = s->bias + s->drift * dt, r[3];
	int prn, n = 0, k;

	for (k = 0; k < 3; k++)
		r[k] = s->r[k] + s->v[k] * dt;
	for (prn = 1; prn <= MAX_PRN && n < max; prn++) {
		double pr, rr, rs[3], llh[3], az, el;

		if (!s->eph[prn].valid)
			continue;
		eph_satpos(&s->eph[prn], t, rs, NULL);
		ecef2llh(r, llh);
		satazel(llh, r, rs, &az, &el);
		if (el < (elev_mask_deg() + 2.0) * M_PI / 180)
			continue;
		if (pvt_model(&s->eph[prn], &s->iono, t, r, s->v, b, s->drift, 0, &pr, &rr))
			continue;
		o[n].prn = prn;
		o[n].pr = pr + s->noise * grand(s);
		o[n].dopp = -(rr + s->noise * 0.02 * grand(s)) / L1_WAVE;
		o[n].has_dopp = 1;
		o[n].cn0 = 30.0 + 18.0 * sin(el);
		n++;
	}
	*trx = gt_add(t, b / CLIGHT);
	return n;
}

void sim_subframes(const struct sim *s, int prn, uint32_t tow_next, uint32_t raw[3][10])
{
	lnav_encode_eph(&s->eph[prn], tow_next, raw);
}

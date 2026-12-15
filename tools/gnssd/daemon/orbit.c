// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * a13-gnssd: satellite position and clock from the broadcast ephemeris and
 * almanac (IS-GPS-200 20.3.3.3.3, Table 20-IV; 20.3.3.5.2.3), GPS time
 * arithmetic, coordinates and the signal corrections: Klobuchar ionosphere
 * (IS-GPS-200 20.3.3.5.2.5), a standard-atmosphere troposphere, and the
 * Earth-rotation (Sagnac) correction.
 *
 * Clean-room: written from the public IS-GPS-200 and textbook geodesy.
 */
#include <math.h>

#include "nav.h"

double gt_diff(struct gtime a, struct gtime b)
{
	return (a.week - b.week) * WEEK_S + (a.tow - b.tow);
}

struct gtime gt_add(struct gtime a, double s)
{
	a.tow += s;
	while (a.tow >= WEEK_S) {
		a.tow -= WEEK_S;
		a.week++;
	}
	while (a.tow < 0) {
		a.tow += WEEK_S;
		a.week--;
	}
	return a;
}

double tk_wrap(double t)
{
	if (t > 302400.0)
		t -= WEEK_S;
	else if (t < -302400.0)
		t += WEEK_S;
	return t;
}

static double kepler(double m, double e)
{
	double E = m;
	int i;

	for (i = 0; i < 30; i++) {
		double d = (E - e * sin(E) - m) / (1.0 - e * cos(E));

		E -= d;
		if (fabs(d) < 1e-15)
			break;
	}
	return E;
}

void eph_satpos(const struct eph *e, struct gtime t, double pos[3], double *dts)
{
	struct gtime toe = { e->week, e->toe }, toc = { e->week, e->toc };
	double A = e->sqrta * e->sqrta, tk = tk_wrap(gt_diff(t, toe));
	double n = sqrt(GM_GPS / (A * A * A)) + e->dn;
	double E = kepler(e->m0 + n * tk, e->e), sE = sin(E), cE = cos(E);
	double nu = atan2(sqrt(1.0 - e->e * e->e) * sE, cE - e->e);
	double phi = nu + e->w, s2 = sin(2 * phi), c2 = cos(2 * phi);
	double u = phi + e->cus * s2 + e->cuc * c2;
	double r = A * (1.0 - e->e * cE) + e->crs * s2 + e->crc * c2;
	double i = e->i0 + e->cis * s2 + e->cic * c2 + e->idot * tk;
	double x = r * cos(u), y = r * sin(u);
	double om = e->omg0 + (e->omgd - OMEGA_E) * tk - OMEGA_E * e->toe;
	double dt = tk_wrap(gt_diff(t, toc));

	pos[0] = x * cos(om) - y * cos(i) * sin(om);
	pos[1] = x * sin(om) + y * cos(i) * cos(om);
	pos[2] = y * sin(i);
	/* L1 C/A user: polynomial + relativistic term - T_GD (20.3.3.3.3.1-2) */
	if (dts)
		*dts = e->af0 + e->af1 * dt + e->af2 * dt * dt + F_REL * e->e * e->sqrta * sE - e->tgd;
}

void eph_satposvel(const struct eph *e, struct gtime t, double pos[3], double vel[3],
		   double *dts, double *ddts)
{
	const double h = 0.5;
	double p1[3], p2[3], c1, c2;
	int k;

	eph_satpos(e, t, pos, dts);
	eph_satpos(e, gt_add(t, -h), p1, &c1);
	eph_satpos(e, gt_add(t, h), p2, &c2);
	for (k = 0; k < 3; k++)
		vel[k] = (p2[k] - p1[k]) / (2 * h);
	if (ddts)
		*ddts = (c2 - c1) / (2 * h);
}

void alm_satpos(const struct alm *a, struct gtime t, double pos[3], double *dts)
{
	struct gtime toa = { a->week, a->toa };
	double A = a->sqrta * a->sqrta, tk = tk_wrap(gt_diff(t, toa));
	double E = kepler(a->m0 + sqrt(GM_GPS / (A * A * A)) * tk, a->e);
	double nu = atan2(sqrt(1.0 - a->e * a->e) * sin(E), cos(E) - a->e);
	double u = nu + a->w, r = A * (1.0 - a->e * cos(E));
	double x = r * cos(u), y = r * sin(u);
	double om = a->omg0 + (a->omgd - OMEGA_E) * tk - OMEGA_E * a->toa;

	pos[0] = x * cos(om) - y * cos(a->i) * sin(om);
	pos[1] = x * sin(om) + y * cos(a->i) * cos(om);
	pos[2] = y * sin(a->i);
	if (dts)
		*dts = a->af0 + a->af1 * tk;
}

/* ---- WGS 84 ---- */
#define WGS_A 6378137.0
#define WGS_F (1.0 / 298.257223563)
#define WGS_E2 (WGS_F * (2.0 - WGS_F))

void llh2ecef(const double llh[3], double r[3])
{
	double s = sin(llh[0]), c = cos(llh[0]);
	double N = WGS_A / sqrt(1.0 - WGS_E2 * s * s);

	r[0] = (N + llh[2]) * c * cos(llh[1]);
	r[1] = (N + llh[2]) * c * sin(llh[1]);
	r[2] = (N * (1.0 - WGS_E2) + llh[2]) * s;
}

void ecef2llh(const double r[3], double llh[3])
{
	double p = hypot(r[0], r[1]), lat = atan2(r[2], p * (1.0 - WGS_E2)), N = WGS_A, h = 0;
	int i;

	for (i = 0; i < 10; i++) {
		double s = sin(lat);

		N = WGS_A / sqrt(1.0 - WGS_E2 * s * s);
		h = p / cos(lat) - N;
		lat = atan2(r[2], p * (1.0 - WGS_E2 * N / (N + h)));
	}
	if (p < 1.0) {              /* at a pole */
		lat = r[2] >= 0 ? M_PI / 2 : -M_PI / 2;
		h = fabs(r[2]) - WGS_A * sqrt(1.0 - WGS_E2);
	} else {
		double s = sin(lat);

		N = WGS_A / sqrt(1.0 - WGS_E2 * s * s);
		h = p / cos(lat) - N;
	}
	llh[0] = lat;
	llh[1] = atan2(r[1], r[0]);
	llh[2] = h;
}

void ecef2enu(const double llh[3], const double d[3], double enu[3])
{
	double sl = sin(llh[0]), cl = cos(llh[0]), so = sin(llh[1]), co = cos(llh[1]);

	enu[0] = -so * d[0] + co * d[1];
	enu[1] = -sl * co * d[0] - sl * so * d[1] + cl * d[2];
	enu[2] = cl * co * d[0] + cl * so * d[1] + sl * d[2];
}

void satazel(const double llh[3], const double rr[3], const double rs[3], double *az, double *el)
{
	double d[3] = { rs[0] - rr[0], rs[1] - rr[1], rs[2] - rr[2] }, enu[3];
	double n;

	ecef2enu(llh, d, enu);
	n = sqrt(enu[0] * enu[0] + enu[1] * enu[1] + enu[2] * enu[2]);
	*az = atan2(enu[0], enu[1]);
	if (*az < 0)
		*az += 2 * M_PI;
	*el = asin(enu[2] / n);
}

/* Klobuchar, IS-GPS-200 20.3.3.5.2.5; returns metres on L1. */
double iono_klobuchar(const struct iono *io, const double llh[3], double az, double el, double tow)
{
	double E = el / GPS_PI, phu = llh[0] / GPS_PI, lmu = llh[1] / GPS_PI;
	double psi = 0.0137 / (E + 0.11) - 0.022;
	double phi = phu + psi * cos(az), lam, phm, t, F, amp, per, x, T;

	if (!io->valid)
		return 0.0;
	if (phi > 0.416)
		phi = 0.416;
	else if (phi < -0.416)
		phi = -0.416;
	lam = lmu + psi * sin(az) / cos(phi * GPS_PI);
	phm = phi + 0.064 * cos((lam - 1.617) * GPS_PI);
	t = fmod(4.32e4 * lam + tow, 86400.0);
	if (t < 0)
		t += 86400.0;
	F = 1.0 + 16.0 * pow(0.53 - E, 3);
	amp = io->a[0] + phm * (io->a[1] + phm * (io->a[2] + phm * io->a[3]));
	per = io->b[0] + phm * (io->b[1] + phm * (io->b[2] + phm * io->b[3]));
	if (amp < 0)
		amp = 0;
	if (per < 72000.0)
		per = 72000.0;
	x = 2 * GPS_PI * (t - 50400.0) / per;
	T = fabs(x) >= 1.57 ? F * 5e-9 : F * (5e-9 + amp * (1 - x * x / 2 + x * x * x * x / 24));
	return CLIGHT * T;
}

/* Saastamoinen zenith delays for a standard atmosphere, with a simple
 * 1/sin mapping (Black-Eisner style); metres. */
double tropo_delay(const double llh[3], double el)
{
	double h = llh[2] < -500 ? -500 : llh[2] > 9000 ? 9000 : llh[2];
	double P = 1013.25 * pow(1.0 - 2.2557e-5 * h, 5.2568);
	double zhd = 0.0022768 * P / (1.0 - 0.00266 * cos(2 * llh[0]) - 0.00028 * h / 1000.0);
	double zwd = 0.1 * exp(-h / 2000.0);
	double s = sin(el);

	if (el < 0)
		s = 0;
	return (zhd + zwd) * 1.001 / sqrt(0.002001 + s * s);
}

/* The satellite position at transmission seen in the ECEF frame at
 * reception: rotate about Z by the Earth's turn during the travel time. */
void sagnac_rotate(const double rs[3], double tau, double out[3])
{
	double a = OMEGA_E * tau, c = cos(a), s = sin(a);
	double x = rs[0], y = rs[1];

	out[0] = c * x + s * y;
	out[1] = -s * x + c * y;
	out[2] = rs[2];
}

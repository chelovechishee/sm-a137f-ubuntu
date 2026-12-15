// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * a13-gnssd: position, velocity and time from GPS L1 C/A pseudoranges and
 * Doppler: weighted least squares for position and clock bias, an
 * elevation mask, DOP, a RAIM-lite single-outlier exclusion, and a linear
 * least-squares velocity and clock drift from Doppler.
 *
 * Measurement model (receiver time tags trx, satellite clock dts):
 *   t_tx(sat clock) = trx - pr/c;  t_tx = t_tx(sat clock) - dts
 *   pr = |R(tau) rs(t_tx) - r| + b - c*dts + I + T
 * with R(tau) the Earth's rotation during the travel time tau.
 *
 * Clean-room: written from the public IS-GPS-200 (20.3.3.3.3) and
 * standard least-squares navigation; no vendor code.
 */
#include <math.h>
#include <string.h>

#include "nav.h"

#define ELEV_MASK_DEG 5.0
#define RAIM_RMS 25.0           /* m: above this, look for one bad satellite */
#define MAX_ITER 15

double elev_mask_deg(void) { return ELEV_MASK_DEG; }

struct sv {
	int prn;
	double pr, cn0, dopp;
	int has_dopp, use;
	double rs[3], vs[3], dts, ddts;
	double rsr[3], u[3], rho, az, el, res;
};

static double norm3(const double a[3]) { return sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]); }

/* Solve the symmetric n x n system A x = b (n <= 4) and give A's inverse;
 * 0 on success. Gauss-Jordan with partial pivoting. */
static int solve4(int n, double A[4][4], const double b[4], double x[4], double inv[4][4])
{
	double M[4][9];
	int i, j, k;

	for (i = 0; i < n; i++) {
		for (j = 0; j < n; j++) {
			M[i][j] = A[i][j];
			M[i][n + j] = i == j;
		}
		M[i][2 * n] = b ? b[i] : 0;
	}
	for (i = 0; i < n; i++) {
		int p = i;

		for (k = i + 1; k < n; k++)
			if (fabs(M[k][i]) > fabs(M[p][i]))
				p = k;
		if (fabs(M[p][i]) < 1e-12)
			return -1;
		if (p != i)
			for (j = 0; j <= 2 * n; j++) {
				double t = M[i][j];

				M[i][j] = M[p][j];
				M[p][j] = t;
			}
		for (j = 2 * n; j >= i; j--)
			M[i][j] /= M[i][i];
		for (k = 0; k < n; k++) {
			double f = M[k][i];

			if (k == i || f == 0)
				continue;
			for (j = i; j <= 2 * n; j++)
				M[k][j] -= f * M[i][j];
		}
	}
	for (i = 0; i < n; i++) {
		if (x)
			x[i] = M[i][2 * n];
		if (inv)
			for (j = 0; j < n; j++)
				inv[i][j] = M[i][n + j];
	}
	return 0;
}

/* geometry and corrections for one satellite from position x */
static double predict(struct sv *s, const double x[4], const struct iono *io, int flags,
		      struct gtime trx, int *near_earth)
{
	double d[3], llh[3], tau = 0, corr = 0;
	int k, it;

	for (it = 0; it < 3; it++) {
		double rot[3];

		sagnac_rotate(s->rs, tau, rot);
		for (k = 0; k < 3; k++)
			d[k] = rot[k] - x[k];
		tau = norm3(d) / CLIGHT;
		memcpy(s->rsr, rot, sizeof(rot));
	}
	s->rho = norm3(d);
	for (k = 0; k < 3; k++)
		s->u[k] = d[k] / s->rho;
	*near_earth = norm3(x) > 6.0e6 && norm3(x) < 7.0e6;
	if (*near_earth) {
		ecef2llh(x, llh);
		satazel(llh, x, s->rsr, &s->az, &s->el);
		if (!(flags & PVT_NO_IONO))
			corr += iono_klobuchar(io, llh, s->az, s->el, trx.tow);
		if (!(flags & PVT_NO_TROPO))
			corr += tropo_delay(llh, s->el);
	} else {
		s->az = 0;
		s->el = M_PI / 2;
	}
	return s->rho + x[3] - CLIGHT * s->dts + corr;
}

/* Weighted Gauss-Newton on the satellites marked use; the unweighted
 * residual RMS, or -1. */
static double ls_pos(struct sv *s, int n, double x[4], const struct iono *io, int flags,
		     struct gtime trx, double Q[4][4])
{
	int it, i, j, k, m = 0, near = 0;

	for (i = 0; i < n; i++)
		m += s[i].use;
	if (m < 4)
		return -1;
	for (it = 0; it < MAX_ITER; it++) {
		double A[4][4] = { { 0 } }, b[4] = { 0 }, dx[4], dn;

		for (i = 0; i < n; i++) {
			double h[4], v, w;

			if (!s[i].use)
				continue;
			v = s[i].pr - predict(&s[i], x, io, flags, trx, &near);
			s[i].res = v;
			for (k = 0; k < 3; k++)
				h[k] = -s[i].u[k];
			h[3] = 1.0;
			w = near ? fmax(sin(s[i].el) * sin(s[i].el), 0.05) : 1.0;
			for (j = 0; j < 4; j++) {
				b[j] += w * h[j] * v;
				for (k = 0; k < 4; k++)
					A[j][k] += w * h[j] * h[k];
			}
		}
		if (solve4(4, A, b, dx, NULL))
			return -1;
		for (k = 0; k < 4; k++)
			x[k] += dx[k];
		dn = sqrt(dx[0] * dx[0] + dx[1] * dx[1] + dx[2] * dx[2] + dx[3] * dx[3]);
		if (dn < 1e-5)
			break;
	}
	/* final residuals and the unweighted geometry for DOP */
	{
		double A[4][4] = { { 0 } }, sse = 0, llh[3];

		ecef2llh(x, llh);
		for (i = 0; i < n; i++) {
			double h[4], enu[3];

			if (!s[i].use)
				continue;
			s[i].res = s[i].pr - predict(&s[i], x, io, flags, trx, &near);
			sse += s[i].res * s[i].res;
			ecef2enu(llh, s[i].u, enu);
			for (k = 0; k < 3; k++)
				h[k] = -enu[k];
			h[3] = 1.0;
			for (j = 0; j < 4; j++)
				for (k = 0; k < 4; k++)
					A[j][k] += h[j] * h[k];
		}
		if (solve4(4, A, NULL, NULL, Q))
			return -1;
		return sqrt(sse / m);
	}
}

/* The modelled measurement for a simulated receiver (the simulator and the
 * tests): true reception time t, position r, velocity v, clock b, drift. */
static double model_pr(const struct eph *e, const struct iono *io, struct gtime t,
		       const double r[3], double b, int flags, double *el_out)
{
	double tau = 0.075, rs[3], rot[3], dts = 0, d[3], llh[3], az, el, corr = 0;
	int it, k;

	for (it = 0; it < 6; it++) {
		eph_satpos(e, gt_add(t, -tau), rs, &dts);
		sagnac_rotate(rs, tau, rot);
		for (k = 0; k < 3; k++)
			d[k] = rot[k] - r[k];
		tau = norm3(d) / CLIGHT;
	}
	ecef2llh(r, llh);
	satazel(llh, r, rot, &az, &el);
	if (!(flags & PVT_NO_IONO))
		corr += iono_klobuchar(io, llh, az, el, gt_add(t, b / CLIGHT).tow);
	if (!(flags & PVT_NO_TROPO))
		corr += tropo_delay(llh, el);
	if (el_out)
		*el_out = el;
	return CLIGHT * tau + b - CLIGHT * dts + corr;
}

int pvt_model(const struct eph *e, const struct iono *io, struct gtime t, const double r[3],
	      const double v[3], double bias, double drift, int flags, double *pr, double *rr)
{
	const double h = 0.5;
	double r1[3], r2[3], el;
	int k;

	*pr = model_pr(e, io, t, r, bias, flags, &el);
	for (k = 0; k < 3; k++) {
		r1[k] = r[k] - v[k] * h;
		r2[k] = r[k] + v[k] * h;
	}
	*rr = (model_pr(e, io, gt_add(t, h), r2, bias + drift * h, flags, NULL) -
	       model_pr(e, io, gt_add(t, -h), r1, bias - drift * h, flags, NULL)) / (2 * h);
	return el > 0 ? 0 : -1;
}

static int ls_vel(struct sv *s, int n, double v[4])
{
	double A[4][4] = { { 0 } }, b[4] = { 0 };
	int i, j, k, m = 0;

	for (i = 0; i < n; i++) {
		double h[4], y, rot[3];

		if (!s[i].use || !s[i].has_dopp)
			continue;
		sagnac_rotate(s[i].vs, s[i].rho / CLIGHT, rot);
		/* rr = u.(R vs - v) + drift - c*ddts */
		y = -s[i].dopp * L1_WAVE - (s[i].u[0] * rot[0] + s[i].u[1] * rot[1] +
					     s[i].u[2] * rot[2]) + CLIGHT * s[i].ddts;
		for (k = 0; k < 3; k++)
			h[k] = -s[i].u[k];
		h[3] = 1.0;
		for (j = 0; j < 4; j++) {
			b[j] += h[j] * y;
			for (k = 0; k < 4; k++)
				A[j][k] += h[j] * h[k];
		}
		m++;
	}
	if (m < 4)
		return -1;
	return solve4(4, A, b, v, NULL);
}

int pvt_solve(const struct obs *o, int n, struct gtime trx, const struct navstore *ns,
	      const double init[4], int flags, struct fix *fx)
{
	struct sv s[MAX_OBS];
	double x[4] = { 0, 0, 0, 0 }, Q[4][4], rms, mask = ELEV_MASK_DEG * M_PI / 180;
	int i, m = 0, k, dropped = 0;

	memset(fx, 0, sizeof(*fx));
	for (i = 0; i < n && m < MAX_OBS; i++) {
		const struct eph *e;
		struct gtime tx;
		double dts;

		if (o[i].prn < 1 || o[i].prn > MAX_PRN)
			continue;
		e = &ns->eph[o[i].prn];
		if (!e->valid || e->health || o[i].pr < 1.5e7 || o[i].pr > 3.0e7)
			continue;
		memset(&s[m], 0, sizeof(s[m]));
		s[m].prn = o[i].prn;
		s[m].pr = o[i].pr;
		s[m].cn0 = o[i].cn0;
		s[m].dopp = o[i].dopp;
		s[m].has_dopp = o[i].has_dopp;
		tx = gt_add(trx, -o[i].pr / CLIGHT);
		eph_satpos(e, tx, s[m].rs, &dts);
		tx = gt_add(tx, -dts);
		eph_satposvel(e, tx, s[m].rs, s[m].vs, &s[m].dts, &s[m].ddts);
		s[m].use = 1;
		m++;
	}
	if (init)
		memcpy(x, init, sizeof(x));
	rms = ls_pos(s, m, x, &ns->iono, flags, trx, Q);
	if (rms < 0)
		return 0;
	/* the elevation mask, now that the position is known */
	for (i = 0; i < m; i++)
		if (s[i].el < mask) {
			s[i].use = 0;
			dropped++;
		}
	if (dropped) {
		rms = ls_pos(s, m, x, &ns->iono, flags, trx, Q);
		if (rms < 0)
			return 0;
	}
	/* RAIM-lite: one bad satellite out of six or more */
	k = 0;
	for (i = 0; i < m; i++)
		k += s[i].use;
	if (!(flags & PVT_NO_RAIM) && rms > RAIM_RMS && k >= 6) {
		double best = 1e30, bx[4] = { 0 }, xx[4];
		int bi = -1;

		for (i = 0; i < m; i++) {
			double r;

			if (!s[i].use)
				continue;
			s[i].use = 0;
			memcpy(xx, x, sizeof(xx));
			r = ls_pos(s, m, xx, &ns->iono, flags, trx, Q);
			if (r >= 0 && r < best) {
				best = r;
				bi = i;
				memcpy(bx, xx, sizeof(bx));
			}
			s[i].use = 1;
		}
		if (bi < 0 || best > RAIM_RMS)
			return 0;       /* more than one bad: no fix this epoch */
		s[bi].use = 0;
		fx->excluded = s[bi].prn;
		memcpy(x, bx, sizeof(x));
		rms = ls_pos(s, m, x, &ns->iono, flags, trx, Q);
		if (rms < 0)
			return 0;
	} else if (rms > RAIM_RMS && k < 6 && !(flags & PVT_NO_RAIM) && k > 4) {
		return 0;               /* inconsistent and nothing to exclude with */
	}
	memcpy(fx->pos, x, sizeof(fx->pos));
	ecef2llh(x, fx->llh);
	fx->bias = x[3];
	fx->t = gt_add(trx, -x[3] / CLIGHT);
	fx->rms = rms;
	fx->gdop = sqrt(Q[0][0] + Q[1][1] + Q[2][2] + Q[3][3]);
	fx->pdop = sqrt(Q[0][0] + Q[1][1] + Q[2][2]);
	fx->hdop = sqrt(Q[0][0] + Q[1][1]);
	fx->vdop = sqrt(Q[2][2]);
	fx->tdop = sqrt(Q[3][3]);
	for (i = 0; i < m; i++) {
		struct satview *v = &fx->view[fx->nview++];

		v->prn = s[i].prn;
		v->az = s[i].az;
		v->el = s[i].el;
		v->cn0 = s[i].cn0;
		v->used = s[i].use;
		if (s[i].use)
			fx->used[fx->nused++] = s[i].prn;
	}
	{
		double vv[4];

		if (ls_vel(s, m, vv) == 0) {
			memcpy(fx->vel, vv, sizeof(fx->vel));
			fx->drift = vv[3];
			ecef2enu(fx->llh, fx->vel, fx->enu_vel);
			fx->has_vel = 1;
		}
	}
	fx->valid = 1;
	return 1;
}

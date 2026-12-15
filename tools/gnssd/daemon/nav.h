/* SPDX-License-Identifier: GPL-2.0-or-later */
/*
 * a13-gnssd: the navigation core (GPS L1 C/A LNAV, PVT, NMEA, state).
 *
 * Clean-room: written from the public IS-GPS-200 and NMEA 0183 standards
 * and SPEC.md (v1); no vendor code.
 */
#ifndef A13_NAV_H
#define A13_NAV_H

#include <stdint.h>

#define GPS_PI 3.1415926535898          /* IS-GPS-200's value of pi */
#define CLIGHT 299792458.0
#define GM_GPS 3.986005e14
#define OMEGA_E 7.2921151467e-5
#define F_REL (-4.442807633e-10)
#define L1_HZ 1575.42e6
#define L1_WAVE (CLIGHT / L1_HZ)
#define WEEK_S 604800.0
#define MAX_PRN 32
#define MAX_OBS 32

struct gtime { int week; double tow; };

double gt_diff(struct gtime a, struct gtime b);         /* a - b, seconds */
struct gtime gt_add(struct gtime a, double s);
double tk_wrap(double t);                                /* into +-302400 s */

/* ---- ephemeris and almanac (IS-GPS-200 20.3.3) ---- */
struct eph {
	int valid, prn, week, iodc, iode, ura, health, fit;
	double tgd, toc, af0, af1, af2;
	double crs, dn, m0, cuc, e, cus, sqrta, toe, cic, omg0, cis, i0, crc, w, omgd, idot;
};
struct alm {
	int valid, prn, week, health;
	double toa, e, i, omgd, sqrta, omg0, w, m0, af0, af1;
};
struct iono { int valid; double a[4], b[4]; };
struct utcp { int valid; double a0, a1; int tot, wnt, dtls, wnlsf, dn, dtlsf; };

void eph_satpos(const struct eph *e, struct gtime t, double pos[3], double *dts);
void eph_satposvel(const struct eph *e, struct gtime t, double pos[3], double vel[3],
		   double *dts, double *ddts);
void alm_satpos(const struct alm *a, struct gtime t, double pos[3], double *dts);

/* ---- LNAV words and subframes (IS-GPS-200 20.3.5) ---- */
int lnav_word_ok(uint32_t w30, int d29s, int d30s);
uint32_t lnav_word_data(uint32_t w30, int d30s);
uint32_t lnav_word_make(uint32_t d24, int d29s, int d30s, int solve);
int lnav_subframe_data(const uint32_t raw[10], uint32_t d[10]);
/* 1..5 for a decoded subframe, 0 for a bad one */
int lnav_subframe_id(const uint32_t d[10]);
uint32_t lnav_tow(const uint32_t d[10]);

struct lnav_buf { uint32_t sf[3][10]; int have; };      /* subframes 1-3 */
struct navstore {
	struct eph eph[MAX_PRN + 1];
	struct alm alm[MAX_PRN + 1];
	struct iono iono;
	struct utcp utc;
	struct lnav_buf buf[MAX_PRN + 1];
	int alm_week;           /* WNa from subframe 5 page 25, -1 unknown */
	int last_week;          /* from subframe 1, -1 unknown */
};
void navstore_init(struct navstore *ns);
/* d: 10 data words (24 bits each, parity stripped). Returns the subframe id
 * on success; a complete subframe 1-3 set becomes ns->eph[prn]. */
int lnav_decode(struct navstore *ns, int prn, const uint32_t d[10]);
/* encoders for the simulator and the tests */
void lnav_encode_eph(const struct eph *e, uint32_t tow_next, uint32_t raw[3][10]);
void lnav_encode_iono(const struct iono *io, const struct utcp *u, uint32_t tow_next,
		      uint32_t raw[10]);
void lnav_encode_alm(const struct alm *a, int sfid, uint32_t tow_next, uint32_t raw[10]);

/* ---- coordinates ---- */
void ecef2llh(const double r[3], double llh[3]);
void llh2ecef(const double llh[3], double r[3]);
void ecef2enu(const double llh[3], const double d[3], double enu[3]);
void satazel(const double llh[3], const double rr[3], const double rs[3], double *az, double *el);

/* ---- corrections ---- */
double iono_klobuchar(const struct iono *io, const double llh[3], double az, double el, double tow);
double tropo_delay(const double llh[3], double el);
void sagnac_rotate(const double rs[3], double tau, double out[3]);

/* ---- PVT ---- */
struct obs {
	int prn;
	double pr;              /* m, receiver clock time tags */
	double dopp;            /* Hz, positive approaching */
	double cn0;
	int has_dopp;
};
struct satview { int prn; double az, el, cn0; int used; };
struct fix {
	int valid;
	struct gtime t;         /* GPS time of reception (receiver clock corrected) */
	double pos[3], llh[3], vel[3], enu_vel[3];
	int has_vel;
	double bias, drift;     /* m and m/s */
	int nused, used[MAX_OBS];
	int excluded;           /* RAIM-lite: a PRN left out, 0 none */
	double gdop, pdop, hdop, vdop, tdop, rms;
	int nview;
	struct satview view[MAX_OBS];
};
#define PVT_NO_IONO 1
#define PVT_NO_TROPO 2
#define PVT_NO_RAIM 4
int pvt_solve(const struct obs *o, int n, struct gtime trx, const struct navstore *ns,
	      const double init[4], int flags, struct fix *fx);
/* the modelled pseudorange and range rate for given truth (simulator) */
int pvt_model(const struct eph *e, const struct iono *io, struct gtime t_true, const double r[3],
	      const double v[3], double bias, double drift, int flags, double *pr, double *rr);
double elev_mask_deg(void);

/* ---- NMEA 0183 ---- */
#define NMEA_MAX 120
int nmea_checksum_ok(const char *line);
void gps2utc(struct gtime t, int dtls, int *y, int *mo, int *d, int *h, int *mi, double *s);
int nmea_epoch(const struct fix *fx, int dtls, char out[][NMEA_MAX + 3], int max);

/* ---- the engine (nav.c) and its state file (state.c) ---- */
struct nav {
	struct navstore ns;
	struct fix last;
	int have_last;
	double last_pos[3];     /* from the state file or a fix */
	int have_pos;
	double drift;           /* clock estimate */
	int have_drift;
	uint64_t epochs, fixes;
};
void nav_init(struct nav *nv);
int nav_epoch(struct nav *nv, struct gtime trx, const struct obs *o, int n, struct fix *fx);
int state_save(const struct nav *nv, const char *path);
int state_load(struct nav *nv, const char *path, struct gtime now);
struct gtime unix2gps(double unix_s);

/* ---- simulator (tests and --synthetic) ---- */
struct sim {
	struct eph eph[MAX_PRN + 1];
	struct iono iono;
	struct utcp utc;
	double llh[3], r[3], v[3], bias, drift, noise;
	uint32_t rng;
};
void sim_init(struct sim *s, const double llh[3], struct gtime t0, uint32_t seed);
int sim_epoch(struct sim *s, struct gtime t_true, struct obs *o, int max, struct gtime *trx);
void sim_subframes(const struct sim *s, int prn, uint32_t tow_next, uint32_t raw[3][10]);

#endif

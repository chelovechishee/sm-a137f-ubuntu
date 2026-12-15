// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * a13-gnssd: GPS L1 C/A LNAV words and subframes (IS-GPS-200, 20.3.2-20.3.5):
 * parity, ephemeris (subframes 1-3), almanac (subframe 5 pages 1-24,
 * subframe 4 SV IDs 25-32), WNa (SV ID 51), ionosphere and UTC (SV ID 56).
 * The encoders exist for the simulator and the tests.
 *
 * Clean-room: written from the public IS-GPS-200 only.
 */
#include <math.h>
#include <string.h>

#include "nav.h"

/* parity equations, IS-GPS-200 Table 20-XIV: data bits d1..d24 per D25..D30 */
static const int PAR[6][16] = {
	{ 1, 2, 3, 5, 6, 10, 11, 12, 13, 14, 17, 18, 20, 23, 0 },
	{ 2, 3, 4, 6, 7, 11, 12, 13, 14, 15, 18, 19, 21, 24, 0 },
	{ 1, 3, 4, 5, 7, 8, 12, 13, 14, 15, 16, 19, 20, 22, 0 },
	{ 2, 4, 5, 6, 8, 9, 13, 14, 15, 16, 17, 20, 21, 23, 0 },
	{ 1, 3, 5, 6, 7, 9, 10, 14, 15, 16, 17, 18, 21, 22, 24, 0 },
	{ 3, 5, 6, 8, 9, 10, 11, 13, 15, 19, 22, 23, 24, 0 },
};
/* which previous-word bit (D29* or D30*) enters each equation */
static const int PREV30[6] = { 0, 1, 0, 1, 1, 0 };

static uint32_t parity(uint32_t d, int d29s, int d30s)
{
	uint32_t p = 0;
	int i, j;

	for (i = 0; i < 6; i++) {
		int b = PREV30[i] ? d30s : d29s;

		for (j = 0; PAR[i][j]; j++)
			b ^= (int)(d >> (24 - PAR[i][j])) & 1;
		p = p << 1 | (uint32_t)b;
	}
	return p;
}

int lnav_word_ok(uint32_t w, int d29s, int d30s)
{
	uint32_t d = (w >> 6) & 0xffffff;

	if (d30s)
		d ^= 0xffffff;
	return parity(d, d29s, d30s) == (w & 0x3f);
}

uint32_t lnav_word_data(uint32_t w, int d30s)
{
	uint32_t d = (w >> 6) & 0xffffff;

	return d30s ? d ^ 0xffffff : d;
}

/* A 30-bit word from 24 data bits; solve: choose d23, d24 so that the
 * word's D29 = D30 = 0 (words 2 and 10, IS-GPS-200 20.3.5.2). */
uint32_t lnav_word_make(uint32_t d, int d29s, int d30s, int solve)
{
	uint32_t p;
	int t;

	d &= 0xffffff;
	if (solve) {
		for (t = 0; t < 4; t++) {
			uint32_t dd = (d & ~3u) | (uint32_t)t;

			if ((parity(dd, d29s, d30s) & 3) == 0) {
				d = dd;
				break;
			}
		}
	}
	p = parity(d, d29s, d30s);
	return ((d30s ? d ^ 0xffffff : d) << 6) | p;
}

static int try_words(const uint32_t raw[10], uint32_t d[10], uint32_t inv)
{
	int d29 = 0, d30 = 0, i;

	for (i = 0; i < 10; i++) {
		uint32_t w = (raw[i] ^ inv) & 0x3fffffff;

		if (!lnav_word_ok(w, d29, d30))
			return -1;
		d[i] = lnav_word_data(w, d30);
		d29 = (int)(w >> 1) & 1;
		d30 = (int)w & 1;
	}
	return (d[0] >> 16) == 0x8b ? 0 : -1;
}

/* Parity-checked data words of a subframe; an inverted (180 degree) bit
 * stream is accepted too. 0 on success. */
int lnav_subframe_data(const uint32_t raw[10], uint32_t d[10])
{
	if (try_words(raw, d, 0) == 0)
		return 0;
	return try_words(raw, d, 0x3fffffff);
}

int lnav_subframe_id(const uint32_t d[10])
{
	int id = (int)(d[1] >> 2) & 7;

	return (d[0] >> 16) == 0x8b && id >= 1 && id <= 5 ? id : 0;
}

uint32_t lnav_tow(const uint32_t d[10]) { return d[1] >> 7; }

/* field access: word 1..10, bit 1..24 of its data, len bits */
static uint32_t ub(const uint32_t *d, int w, int b, int len)
{
	return (d[w - 1] >> (25 - b - len)) & ((1u << len) - 1);
}

static int32_t sx(uint32_t v, int len)
{
	return len == 32 ? (int32_t)v : (int32_t)(v << (32 - len)) >> (32 - len);
}

static int32_t sb(const uint32_t *d, int w, int b, int len) { return sx(ub(d, w, b, len), len); }
static uint32_t u32(const uint32_t *d, int w) { return ub(d, w, 17, 8) << 24 | ub(d, w + 1, 1, 24); }

static int full_week(const struct navstore *ns, int wn, int bits)
{
	int ref = ns->last_week > 0 ? ns->last_week : 2448;     /* late 2026 */
	int m = 1 << bits, k = (ref - wn + m / 2) / m;

	return wn + k * m;
}

void navstore_init(struct navstore *ns)
{
	memset(ns, 0, sizeof(*ns));
	ns->alm_week = -1;
	ns->last_week = -1;
}

static void decode_eph(struct navstore *ns, int prn)
{
	const uint32_t *s1 = ns->buf[prn].sf[0], *s2 = ns->buf[prn].sf[1], *s3 = ns->buf[prn].sf[2];
	struct eph e;
	int wn;

	memset(&e, 0, sizeof(e));
	e.prn = prn;
	e.iodc = (int)(ub(s1, 3, 23, 2) << 8 | ub(s1, 8, 1, 8));
	e.iode = (int)ub(s2, 3, 1, 8);
	/* one data set: IODE in 2 and 3 and the IODC's 8 LSBs agree */
	if (e.iode != (int)ub(s3, 10, 1, 8) || e.iode != (e.iodc & 0xff))
		return;
	wn = (int)ub(s1, 3, 1, 10);
	e.ura = (int)ub(s1, 3, 13, 4);
	e.health = (int)ub(s1, 3, 17, 6);
	e.tgd = sb(s1, 7, 17, 8) * 0x1p-31;
	e.toc = ub(s1, 8, 9, 16) * 16.0;
	e.af2 = sb(s1, 9, 1, 8) * 0x1p-55;
	e.af1 = sb(s1, 9, 9, 16) * 0x1p-43;
	e.af0 = sb(s1, 10, 1, 22) * 0x1p-31;
	e.crs = sb(s2, 3, 9, 16) * 0x1p-5;
	e.dn = sb(s2, 4, 1, 16) * 0x1p-43 * GPS_PI;
	e.m0 = sx(u32(s2, 4), 32) * 0x1p-31 * GPS_PI;
	e.cuc = sb(s2, 6, 1, 16) * 0x1p-29;
	e.e = u32(s2, 6) * 0x1p-33;
	e.cus = sb(s2, 8, 1, 16) * 0x1p-29;
	e.sqrta = u32(s2, 8) * 0x1p-19;
	e.toe = ub(s2, 10, 1, 16) * 16.0;
	e.fit = (int)ub(s2, 10, 17, 1);
	e.cic = sb(s3, 3, 1, 16) * 0x1p-29;
	e.omg0 = sx(u32(s3, 3), 32) * 0x1p-31 * GPS_PI;
	e.cis = sb(s3, 5, 1, 16) * 0x1p-29;
	e.i0 = sx(u32(s3, 5), 32) * 0x1p-31 * GPS_PI;
	e.crc = sb(s3, 7, 1, 16) * 0x1p-5;
	e.w = sx(u32(s3, 7), 32) * 0x1p-31 * GPS_PI;
	e.omgd = sb(s3, 9, 1, 24) * 0x1p-43 * GPS_PI;
	e.idot = sb(s3, 10, 9, 14) * 0x1p-43 * GPS_PI;
	e.week = full_week(ns, wn, 10);
	e.valid = 1;
	ns->last_week = e.week;
	ns->eph[prn] = e;
}

static void decode_alm(struct navstore *ns, const uint32_t *d, int svid)
{
	struct alm a;

	memset(&a, 0, sizeof(a));
	a.prn = svid;
	a.e = ub(d, 3, 9, 16) * 0x1p-21;
	a.toa = ub(d, 4, 1, 8) * 4096.0;
	a.i = (0.30 + sb(d, 4, 9, 16) * 0x1p-19) * GPS_PI;
	a.omgd = sb(d, 5, 1, 16) * 0x1p-38 * GPS_PI;
	a.health = (int)ub(d, 5, 17, 8);
	a.sqrta = ub(d, 6, 1, 24) * 0x1p-11;
	a.omg0 = sb(d, 7, 1, 24) * 0x1p-23 * GPS_PI;
	a.w = sb(d, 8, 1, 24) * 0x1p-23 * GPS_PI;
	a.m0 = sb(d, 9, 1, 24) * 0x1p-23 * GPS_PI;
	a.af0 = sx(ub(d, 10, 1, 8) << 3 | ub(d, 10, 20, 3), 11) * 0x1p-20;
	a.af1 = sb(d, 10, 9, 11) * 0x1p-38;
	a.week = ns->alm_week > 0 ? ns->alm_week : ns->last_week;
	a.valid = a.sqrta > 1000.0;     /* a dummy page has all-zero/alternating data */
	ns->alm[svid] = a;
}

static void decode_iono_utc(struct navstore *ns, const uint32_t *d)
{
	struct iono *io = &ns->iono;
	struct utcp *u = &ns->utc;

	io->a[0] = sb(d, 3, 9, 8) * 0x1p-30;
	io->a[1] = sb(d, 3, 17, 8) * 0x1p-27;
	io->a[2] = sb(d, 4, 1, 8) * 0x1p-24;
	io->a[3] = sb(d, 4, 9, 8) * 0x1p-24;
	io->b[0] = sb(d, 4, 17, 8) * 0x1p11;
	io->b[1] = sb(d, 5, 1, 8) * 0x1p14;
	io->b[2] = sb(d, 5, 9, 8) * 0x1p16;
	io->b[3] = sb(d, 5, 17, 8) * 0x1p16;
	io->valid = 1;
	u->a1 = sb(d, 6, 1, 24) * 0x1p-50;
	u->a0 = sx(ub(d, 7, 1, 24) << 8 | ub(d, 8, 1, 8), 32) * 0x1p-30;
	u->tot = (int)ub(d, 8, 9, 8) * 4096;
	u->wnt = (int)ub(d, 8, 17, 8);
	u->dtls = sb(d, 9, 1, 8);
	u->wnlsf = (int)ub(d, 9, 9, 8);
	u->dn = (int)ub(d, 9, 17, 8);
	u->dtlsf = sb(d, 10, 1, 8);
	u->valid = 1;
}

int lnav_decode(struct navstore *ns, int prn, const uint32_t d[10])
{
	int id = lnav_subframe_id(d), svid;

	if (!id || prn < 1 || prn > MAX_PRN)
		return 0;
	if (id <= 3) {
		struct lnav_buf *b = &ns->buf[prn];

		memcpy(b->sf[id - 1], d, 10 * sizeof(uint32_t));
		b->have |= 1 << (id - 1);
		/* a mixed set (an IODE change half-way) fails the IODE check in
		 * decode_eph and leaves the last good ephemeris in place */
		if (b->have == 7)
			decode_eph(ns, prn);
		return id;
	}
	svid = (int)ub(d, 3, 3, 6);
	if (svid >= 1 && svid <= 24 && id == 5)
		decode_alm(ns, d, svid);
	else if (svid >= 25 && svid <= 32 && id == 4)
		decode_alm(ns, d, svid);
	else if (svid == 56 && id == 4)
		decode_iono_utc(ns, d);
	else if (svid == 51 && id == 5)
		ns->alm_week = full_week(ns, (int)ub(d, 3, 17, 8), 8);
	return id;
}

/* ---------------- encoders ---------------- */

static void put(uint32_t *d, int w, int b, int len, int64_t v)
{
	uint32_t m = len == 32 ? 0xffffffffu : (1u << len) - 1;

	d[w - 1] = (d[w - 1] & ~(m << (25 - b - len))) | (((uint32_t)v & m) << (25 - b - len));
}

static void put32(uint32_t *d, int w, int64_t v)
{
	put(d, w, 17, 8, (int64_t)((uint32_t)v >> 24));
	put(d, w + 1, 1, 24, v & 0xffffff);
}

static int64_t q(double v, double scale) { return (int64_t)llround(v / scale); }

static void finish_sf(uint32_t *d, int id, uint32_t tow_next, uint32_t raw[10])
{
	int d29 = 0, d30 = 0, i;

	d[0] = 0x8b << 16;
	d[1] = (tow_next & 0x1ffff) << 7 | (uint32_t)id << 2;
	for (i = 0; i < 10; i++) {
		raw[i] = lnav_word_make(d[i], d29, d30, i == 1 || i == 9);
		d29 = (int)(raw[i] >> 1) & 1;
		d30 = (int)raw[i] & 1;
	}
}

void lnav_encode_eph(const struct eph *e, uint32_t tow_next, uint32_t raw[3][10])
{
	uint32_t d[10];

	memset(d, 0, sizeof(d));
	put(d, 3, 1, 10, e->week % 1024);
	put(d, 3, 13, 4, e->ura);
	put(d, 3, 17, 6, e->health);
	put(d, 3, 23, 2, e->iodc >> 8);
	put(d, 7, 17, 8, q(e->tgd, 0x1p-31));
	put(d, 8, 1, 8, e->iodc & 0xff);
	put(d, 8, 9, 16, q(e->toc, 16));
	put(d, 9, 1, 8, q(e->af2, 0x1p-55));
	put(d, 9, 9, 16, q(e->af1, 0x1p-43));
	put(d, 10, 1, 22, q(e->af0, 0x1p-31));
	finish_sf(d, 1, tow_next, raw[0]);

	memset(d, 0, sizeof(d));
	put(d, 3, 1, 8, e->iode);
	put(d, 3, 9, 16, q(e->crs, 0x1p-5));
	put(d, 4, 1, 16, q(e->dn / GPS_PI, 0x1p-43));
	put32(d, 4, q(e->m0 / GPS_PI, 0x1p-31));
	put(d, 6, 1, 16, q(e->cuc, 0x1p-29));
	put32(d, 6, q(e->e, 0x1p-33));
	put(d, 8, 1, 16, q(e->cus, 0x1p-29));
	put32(d, 8, q(e->sqrta, 0x1p-19));
	put(d, 10, 1, 16, q(e->toe, 16));
	put(d, 10, 17, 1, e->fit);
	finish_sf(d, 2, tow_next + 1, raw[1]);

	memset(d, 0, sizeof(d));
	put(d, 3, 1, 16, q(e->cic, 0x1p-29));
	put32(d, 3, q(e->omg0 / GPS_PI, 0x1p-31));
	put(d, 5, 1, 16, q(e->cis, 0x1p-29));
	put32(d, 5, q(e->i0 / GPS_PI, 0x1p-31));
	put(d, 7, 1, 16, q(e->crc, 0x1p-5));
	put32(d, 7, q(e->w / GPS_PI, 0x1p-31));
	put(d, 9, 1, 24, q(e->omgd / GPS_PI, 0x1p-43));
	put(d, 10, 1, 8, e->iode);
	put(d, 10, 9, 14, q(e->idot / GPS_PI, 0x1p-43));
	finish_sf(d, 3, tow_next + 2, raw[2]);
}

void lnav_encode_iono(const struct iono *io, const struct utcp *u, uint32_t tow_next,
		      uint32_t raw[10])
{
	uint32_t d[10];
	int64_t a0 = q(u->a0, 0x1p-30);

	memset(d, 0, sizeof(d));
	put(d, 3, 1, 2, 1);
	put(d, 3, 3, 6, 56);
	put(d, 3, 9, 8, q(io->a[0], 0x1p-30));
	put(d, 3, 17, 8, q(io->a[1], 0x1p-27));
	put(d, 4, 1, 8, q(io->a[2], 0x1p-24));
	put(d, 4, 9, 8, q(io->a[3], 0x1p-24));
	put(d, 4, 17, 8, q(io->b[0], 0x1p11));
	put(d, 5, 1, 8, q(io->b[1], 0x1p14));
	put(d, 5, 9, 8, q(io->b[2], 0x1p16));
	put(d, 5, 17, 8, q(io->b[3], 0x1p16));
	put(d, 6, 1, 24, q(u->a1, 0x1p-50));
	put(d, 7, 1, 24, (int64_t)((uint32_t)a0 >> 8));
	put(d, 8, 1, 8, a0 & 0xff);
	put(d, 8, 9, 8, u->tot / 4096);
	put(d, 8, 17, 8, u->wnt);
	put(d, 9, 1, 8, u->dtls);
	put(d, 9, 9, 8, u->wnlsf);
	put(d, 9, 17, 8, u->dn);
	put(d, 10, 1, 8, u->dtlsf);
	finish_sf(d, 4, tow_next, raw);
}

void lnav_encode_alm(const struct alm *a, int sfid, uint32_t tow_next, uint32_t raw[10])
{
	uint32_t d[10];
	int64_t af0 = q(a->af0, 0x1p-20);

	memset(d, 0, sizeof(d));
	put(d, 3, 1, 2, 1);
	put(d, 3, 3, 6, a->prn);
	put(d, 3, 9, 16, q(a->e, 0x1p-21));
	put(d, 4, 1, 8, q(a->toa, 4096));
	put(d, 4, 9, 16, q(a->i / GPS_PI - 0.30, 0x1p-19));
	put(d, 5, 1, 16, q(a->omgd / GPS_PI, 0x1p-38));
	put(d, 5, 17, 8, a->health);
	put(d, 6, 1, 24, q(a->sqrta, 0x1p-11));
	put(d, 7, 1, 24, q(a->omg0 / GPS_PI, 0x1p-23));
	put(d, 8, 1, 24, q(a->w / GPS_PI, 0x1p-23));
	put(d, 9, 1, 24, q(a->m0 / GPS_PI, 0x1p-23));
	put(d, 10, 1, 8, (af0 >> 3) & 0xff);
	put(d, 10, 9, 11, q(a->af1, 0x1p-38));
	put(d, 10, 20, 3, af0 & 7);
	finish_sf(d, sfid, tow_next, raw);
}

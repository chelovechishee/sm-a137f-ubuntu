// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * a13-gnssd: NMEA 0183 sentences for GeoClue: GGA, RMC, GSA, GSV (talker
 * GP while only GPS is used). Each line <= 120 bytes before CR LF, as
 * a13-location passed them on (GeoClue keeps 128 bytes of a sentence).
 * The altitude is the WGS 84 ellipsoidal height with a geoid separation of
 * 0 (phase 1 has no geoid model).
 *
 * Clean-room: written from NMEA 0183 v2.3 sentence formats only.
 */
#include <math.h>
#include <stdio.h>
#include <string.h>

#include "nav.h"

#define GPS_UNIX0 315964800.0   /* 1980-01-06 00:00:00 UTC */

static unsigned cks(const char *s)
{
	unsigned c = 0;

	for (s++; *s && *s != '*'; s++)
		c ^= (unsigned char)*s;
	return c;
}

int nmea_checksum_ok(const char *line)
{
	const char *st = strchr(line, '*');
	unsigned v;

	if (line[0] != '$' || !st || sscanf(st + 1, "%2x", &v) != 1)
		return 0;
	return v == cks(line);
}

/* civil date from days since 1970-01-01 (proleptic Gregorian) */
static void civil(long z, int *y, int *m, int *d)
{
	long era, doe, yoe, doy, mp;

	z += 719468;
	era = (z >= 0 ? z : z - 146096) / 146097;
	doe = z - era * 146097;
	yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
	doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
	mp = (5 * doy + 2) / 153;
	*d = (int)(doy - (153 * mp + 2) / 5 + 1);
	*m = (int)(mp < 10 ? mp + 3 : mp - 9);
	*y = (int)(yoe + era * 400 + (*m <= 2));
}

void gps2utc(struct gtime t, int dtls, int *y, int *mo, int *d, int *h, int *mi, double *s)
{
	double u = GPS_UNIX0 + t.week * WEEK_S + t.tow - dtls;
	double days = floor(u / 86400.0), sod = u - days * 86400.0;

	civil((long)days, y, mo, d);
	*h = (int)(sod / 3600);
	*mi = (int)(fmod(sod, 3600) / 60);
	*s = fmod(sod, 60);
}

static int fin(char *buf, int k)
{
	unsigned c = cks(buf);

	return k + sprintf(buf + k, "*%02X", c);
}

static int latlon(char *p, double rad, int is_lat)
{
	double deg = fabs(rad) * 180.0 / M_PI;
	int d = (int)deg;
	double m = (deg - d) * 60.0;

	if (m >= 59.999995) {           /* the rounding would print 60.00000 */
		d++;
		m = 0;
	}
	return is_lat ? sprintf(p, "%02d%08.5f,%c", d, m, rad < 0 ? 'S' : 'N')
		      : sprintf(p, "%03d%08.5f,%c", d, m, rad < 0 ? 'W' : 'E');
}

/* The sentences of one epoch, each NUL-terminated with CR LF; their count. */
int nmea_epoch(const struct fix *fx, int dtls, char out[][NMEA_MAX + 3], int max)
{
	char b[256], tm[16], date[8], la[32], lo[32];
	int y, mo, d, h, mi, n = 0, k, i, nv;
	double s, spd = 0, crs = 0;
	struct satview v[MAX_OBS];

	gps2utc(fx->t, dtls, &y, &mo, &d, &h, &mi, &s);
	snprintf(tm, sizeof(tm), "%02d%02d%05.2f", h, mi, floor(s * 100) / 100);
	snprintf(date, sizeof(date), "%02d%02d%02d", d, mo, y % 100);
	latlon(la, fx->llh[0], 1);
	latlon(lo, fx->llh[1], 0);
	if (fx->has_vel) {
		spd = hypot(fx->enu_vel[0], fx->enu_vel[1]);
		crs = atan2(fx->enu_vel[0], fx->enu_vel[1]) * 180 / M_PI;
		if (crs < 0)
			crs += 360;
	}
#define EMIT(k) do { if (n < max && (k) <= NMEA_MAX) { memcpy(out[n], b, (size_t)(k)); \
		memcpy(out[n] + (k), "\r\n", 3); n++; } } while (0)
	if (fx->valid) {
		k = sprintf(b, "$GPGGA,%s,%s,%s,1,%02d,%.1f,%.1f,M,0.0,M,,", tm, la, lo,
			    fx->nused, fx->hdop, fx->llh[2]);
		k = fin(b, k);
		EMIT(k);
		k = sprintf(b, "$GPRMC,%s,A,%s,%s,%.2f,%.1f,%s,,,A", tm, la, lo,
			    spd * 3600.0 / 1852.0, crs, date);
		k = fin(b, k);
		EMIT(k);
		k = sprintf(b, "$GPGSA,A,3");
		for (i = 0; i < 12; i++)
			k += i < fx->nused ? sprintf(b + k, ",%02d", fx->used[i]) : sprintf(b + k, ",");
		k += sprintf(b + k, ",%.1f,%.1f,%.1f", fx->pdop, fx->hdop, fx->vdop);
		k = fin(b, k);
		EMIT(k);
	} else {
		k = sprintf(b, "$GPGGA,%s,,,,,0,00,,,M,,M,,", tm);
		k = fin(b, k);
		EMIT(k);
		k = sprintf(b, "$GPRMC,%s,V,,,,,,,%s,,,N", tm, date);
		k = fin(b, k);
		EMIT(k);
		k = sprintf(b, "$GPGSA,A,1,,,,,,,,,,,,,,,");
		k = fin(b, k);
		EMIT(k);
	}
	nv = 0;
	for (i = 0; i < fx->nview && nv < MAX_OBS; i++)
		if (fx->view[i].el >= 0)
			v[nv++] = fx->view[i];
	for (i = 0; i < (nv + 3) / 4 || (i == 0 && nv == 0); i++) {
		int j, total = nv ? (nv + 3) / 4 : 1;

		k = sprintf(b, "$GPGSV,%d,%d,%02d", total, i + 1, nv);
		for (j = 4 * i; j < 4 * i + 4 && j < nv; j++) {
			k += sprintf(b + k, ",%02d,%02d,%03d,", v[j].prn,
				     (int)lround(v[j].el * 180 / M_PI),
				     (int)lround(v[j].az * 180 / M_PI) % 360);
			if (v[j].cn0 > 0)
				k += sprintf(b + k, "%02d", (int)lround(fmin(v[j].cn0, 99)));
		}
		k = fin(b, k);
		EMIT(k);
	}
#undef EMIT
	return n;
}

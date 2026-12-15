// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * a13-gnssd unit tests (PC): SHA-256 vectors, the frame codec (SPEC 3)
 * with a fuzz pass, slot splitting and boot-info (SPEC 5), LNAV parity and
 * subframes, orbits, corrections, PVT on synthetic data, NMEA, state file.
 * Everything here is synthetic or from public standards; no vendor bytes.
 *
 * Clean-room: written from SPEC.md (v1), WRITER-BRIEF.md and public ICDs.
 */
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include "gnssd.h"
#include "nav.h"

static int fails, checks;

#define CHECK(c, ...) do { checks++; if (!(c)) { fails++; \
	printf("FAIL %s:%d: ", __FILE__, __LINE__); printf(__VA_ARGS__); printf("\n"); } } while (0)

static uint32_t rs = 2463534242u;
static uint32_t rnd(void) { rs ^= rs << 13; rs ^= rs >> 17; rs ^= rs << 5; return rs; }

/* ---------------- SHA-256 (FIPS 180-4 examples) ---------------- */
static void test_sha(void)
{
	static const struct { const char *in, *out; } v[] = {
		{ "", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" },
		{ "abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" },
		{ "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
		  "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1" },
	};
	uint8_t h[32];
	char hx[65];
	unsigned i;

	for (i = 0; i < 3; i++) {
		sha256(v[i].in, strlen(v[i].in), h);
		hex_encode(h, 32, hx);
		CHECK(!strcmp(hx, v[i].out), "sha256(\"%s\") = %s", v[i].in, hx);
	}
	{
		struct sha256 s;
		static char a[1000];

		memset(a, 'a', sizeof(a));
		sha256_init(&s);
		for (i = 0; i < 1000; i++)
			sha256_update(&s, a, 1000);
		sha256_final(&s, h);
		hex_encode(h, 32, hx);
		CHECK(!strcmp(hx, "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"),
		      "sha256(1e6 x a) = %s", hx);
	}
}

/* ---------------- frame codec ---------------- */
struct got { int n; struct frame f[64]; };
static struct got G;
static void collect(void *ctx, const struct frame *f)
{
	(void)ctx;
	if (G.n < 64)
		G.f[G.n] = *f;
	G.n++;
}

static void test_frame(void)
{
	static const uint8_t ex[] = { 0xAA, 0xF0, 0x06, 0x00, 0x05, 0xFE, 0x04, 0x00, 0x0D, 0x01,
				      0xAA, 0x0F };
	uint8_t out[FR_MAX_WIRE], d[8] = { 0x04, 0x00 };
	struct fdec dec;
	size_t k, i;

	k = frame_encode(0x05, d, 2, out, sizeof(out));
	CHECK(k == sizeof(ex) && !memcmp(out, ex, k), "SPEC example frame encodes");
	fdec_init(&dec);
	G.n = 0;
	for (i = 0; i < sizeof(ex); i++)                /* one byte at a time */
		fdec_feed(&dec, ex + i, 1, collect, NULL);
	CHECK(G.n == 1 && G.f[0].type == 5 && G.f[0].n == 2 && G.f[0].data[0] == 4,
	      "SPEC example frame decodes split");

	/* stuffing of 0xAA and 0xDE in every field */
	{
		uint8_t s[4] = { 0xAA, 0xDE, 0x00, 0xAA };

		k = frame_encode(0xAA, s, 4, out, sizeof(out));
		CHECK(memmem(out + 2, k - 4, "\xDE\xDF", 2) && memmem(out + 2, k - 4, "\xDE\xE0", 2),
		      "stuffed");
		for (i = 2; i < k - 2; i++)
			CHECK(out[i] != 0xAA, "no bare 0xAA inside a frame (byte %zu)", i);
		fdec_init(&dec);
		G.n = 0;
		fdec_feed(&dec, out, k, collect, NULL);
		CHECK(G.n == 1 && G.f[0].type == 0xAA && G.f[0].n == 4 && !memcmp(G.f[0].data, s, 4),
		      "stuffed frame round-trips");
	}
	/* bad checksum: dropped and counted */
	{
		uint8_t bad[sizeof(ex)];

		memcpy(bad, ex, sizeof(ex));
		bad[8] ^= 1;
		fdec_init(&dec);
		G.n = 0;
		fdec_feed(&dec, bad, sizeof(bad), collect, NULL);
		fdec_feed(&dec, ex, sizeof(ex), collect, NULL);
		CHECK(G.n == 1 && dec.s.bad_sum == 1, "bad checksum dropped, next frame kept");
	}
	/* LEN's top bits: not part of the length, kept in the record (A10) */
	{
		uint8_t b[16] = { 0xAA, 0xF0, 0x06, 0x50, 0x05, 0xFE, 0x04, 0x00, 0, 0, 0xAA, 0x0F };
		uint16_t s = frame_checksum(b + 2, 6);

		b[8] = (uint8_t)s;
		b[9] = (uint8_t)(s >> 8);
		fdec_init(&dec);
		G.n = 0;
		fdec_feed(&dec, b, 12, collect, NULL);
		CHECK(G.n == 1 && G.f[0].len_field == 0x5006, "LEN top 4 bits kept, length ok");
	}
	/* a good checksum but an ID high byte other than 0xFE: a decode error (A10) */
	{
		uint8_t b[16] = { 0xAA, 0xF0, 0x06, 0x00, 0x05, 0xFD, 0x04, 0x00, 0, 0, 0xAA, 0x0F };
		uint16_t s = frame_checksum(b + 2, 6);

		b[8] = (uint8_t)s;
		b[9] = (uint8_t)(s >> 8);
		fdec_init(&dec);
		G.n = 0;
		fdec_feed(&dec, b, 12, collect, NULL);
		fdec_feed(&dec, ex, sizeof(ex), collect, NULL);
		CHECK(G.n == 1 && dec.s.bad_id == 1 && dec.s.bad_sum == 0,
		      "ID 0xFD.. dropped as a decode error, next frame kept");
	}
	/* a wrong LEN, a bad escape, a sync inside a frame */
	{
		uint8_t b[] = { 0xAA, 0xF0, 0x07, 0x00, 0x05, 0xFE, 0x04, 0x00, 0x0E, 0x01, 0xAA, 0x0F };
		uint8_t e[] = { 0xAA, 0xF0, 0x06, 0x00, 0xDE, 0x11, 0x00 };
		uint8_t r[] = { 0xAA, 0xF0, 0x06, 0x00, 0x05 };

		fdec_init(&dec);
		G.n = 0;
		fdec_feed(&dec, b, sizeof(b), collect, NULL);
		fdec_feed(&dec, e, sizeof(e), collect, NULL);
		fdec_feed(&dec, ex, sizeof(ex), collect, NULL);
		fdec_feed(&dec, r, sizeof(r), collect, NULL);
		fdec_feed(&dec, ex, sizeof(ex), collect, NULL);
		CHECK(G.n == 2 && dec.s.bad_len == 1 && dec.s.bad_esc == 1 && dec.s.resync == 1,
		      "bad LEN %llu, bad escape %llu, resync %llu, frames %d",
		      (unsigned long long)dec.s.bad_len, (unsigned long long)dec.s.bad_esc,
		      (unsigned long long)dec.s.resync, G.n);
	}
	/* obfuscation is a bijection and the de-obfuscation undoes it */
	{
		uint8_t a[256], b[256];
		int seen[256] = { 0 }, ok = 1;

		for (i = 0; i < 256; i++)
			a[i] = b[i] = (uint8_t)i;
		dsp_obfuscate(b, 256);
		for (i = 0; i < 256; i++)
			seen[b[i]]++;
		dsp_deobfuscate(b, 256);
		for (i = 0; i < 256; i++)
			ok &= seen[i] == 1 && a[i] == b[i];
		CHECK(ok, "obfuscation round-trips");
	}
	/* the corrected hint (SPEC 3.3 v1.1, A1): plain 0x00 is 0xCA on the
	 * wire, and a wire 0x00 decodes to 0x59 */
	{
		uint8_t z = 0x00, w = 0xCA, w0 = 0x00;

		dsp_obfuscate(&z, 1);
		dsp_deobfuscate(&w, 1);
		dsp_deobfuscate(&w0, 1);
		CHECK(z == 0xCA && w == 0x00 && w0 == 0x59,
		      "hint: 0x00 -> 0x%02x on the wire, wire 0xCA -> 0x%02x, wire 0x00 -> 0x%02x",
		      z, w, w0);
	}
}

/* fuzz: random frames, junk between, random chunking, truncated frames */
static void test_fuzz(void)
{
	enum { NF = 3000 };
	static uint8_t stream[NF * 3200], data[1600];
	static struct { uint8_t type; uint16_t n; uint32_t sum; int real; } want[NF];
	size_t len = 0, pos;
	int i, nwant = 0, got = 0, bad = 0;
	struct fdec dec;

	for (i = 0; i < NF; i++) {
		int n = (int)(rnd() % 1500), j, mode = (int)(rnd() % 10);
		uint8_t buf[FR_MAX_WIRE];
		size_t k;
		uint32_t sum = 0;

		for (j = 0; j < n; j++) {
			uint32_t r = rnd() % 8;

			data[j] = r == 0 ? 0xAA : r == 1 ? 0xDE : r == 2 ? 0xF0 : (uint8_t)rnd();
			sum = sum * 31 + data[j];
		}
		want[nwant].type = (uint8_t)rnd();
		k = frame_encode(want[nwant].type, data, (size_t)n, buf, sizeof(buf));
		want[nwant].n = (uint16_t)n;
		want[nwant].sum = sum;
		if (mode == 0) {                        /* truncated: never decodes */
			k = 1 + rnd() % (k - 2);
		} else {
			nwant++;
		}
		memcpy(stream + len, buf, k);
		len += k;
		if (mode <= 2) {                        /* junk without a sync marker */
			int jn = (int)(rnd() % 40);

			for (j = 0; j < jn; j++) {
				uint8_t c = (uint8_t)rnd();

				stream[len++] = c == 0xAA ? 0x55 : c;
			}
		}
	}
	fdec_init(&dec);
	for (pos = 0; pos < len;) {
		size_t c = 1 + rnd() % 3000;
		struct frame *fp;

		if (c > len - pos)
			c = len - pos;
		G.n = 0;
		fdec_feed(&dec, stream + pos, c, collect, NULL);
		for (i = 0; i < G.n && i < 64; i++) {
			uint32_t sum = 0;
			size_t j;

			fp = &G.f[i];
			for (j = 0; j < fp->n; j++)
				sum = sum * 31 + fp->data[j];
			if (got < nwant && fp->type == want[got].type && fp->n == want[got].n &&
			    sum == want[got].sum)
				got++;
			else
				bad++;
		}
		pos += c;
	}
	CHECK(got == nwant && bad == 0, "fuzz: %d of %d frames in order, %d unexpected", got,
	      nwant, bad);
}

/* ---------------- slots, boot-info, image ---------------- */
static void test_boot(void)
{
	static uint8_t code[63898];
	struct slot s[MAX_SLOTS];
	size_t i, total = 0;
	int n, j, ok = 1;

	memset(code, 0x11, sizeof(code));
	for (i = 0; i < 13; i++)
		code[i * 50] = 0xAA;                    /* chunk 0: 13 -> 1413, one slot */
	for (i = 0; i < 14; i++)
		code[1400 + i * 50] = 0xDE;             /* chunk 1: 14 -> split */
	for (i = 0; i < 20; i++)
		code[63000 + i * 40] = 0xAA;            /* the last, short chunk: 898 + 20 */
	n = boot_slots(code, sizeof(code), s, MAX_SLOTS);
	CHECK(n == 47, "slots: %d (46 chunks, one split)", n);
	CHECK(s[0].len == 1400 && s[1].len == 700 && s[2].len == 700 && s[2].off == 2100,
	      "split at 700");
	for (j = 0; j < n; j++) {
		ok &= s[j].off == total;
		total += s[j].len;
		ok &= s[j].len + stuffed_extra(code + s[j].off, s[j].len) <= FRAG_LIMIT;
	}
	CHECK(ok && total == sizeof(code), "slots cover the code, each fits 1413 stuffed");

	{
		uint8_t tmpl[BOOTINFO_LEN], out[BOOTINFO_LEN], img[16] = { 4, 0, 0x34, 0x12, 0x38, 0x12,
									  0x99, 0x77 };
		struct dsp_image im;
		char err[200];

		CHECK(image_parse(&im, img, 16, err, sizeof(err)) == 0, "image self-check 2*4+8");
		CHECK(image_parse(&im, img, 15, err, sizeof(err)) != 0, "image self-check refuses");
		for (j = 0; j < BOOTINFO_LEN; j++)
			tmpl[j] = (uint8_t)(j * 7 + 3);
		bootinfo_build(tmpl, &im, 49, out);
		CHECK(out[2] == 0 && out[3] == 0 && !memcmp(out + 14, img, 8) && out[22] == 48 &&
		      out[23] == 0 && out[96] == 0x68 && out[97] == 0x67 && out[102] == 1,
		      "boot-info fields");
		for (j = 0, ok = 1; j < BOOTINFO_LEN; j++)
			if (!(j == 2 || j == 3 || (j >= 14 && j <= 23) || j == 96 || j == 97 || j == 102))
				ok &= out[j] == tmpl[j];
		CHECK(ok, "boot-info keeps every calibration byte of the template");
	}
	/* A8: host types stop at 0x1C; 0x1D is never sent */
	{
		struct dev d = { .is_sock = 1 };
		int sv[2];
		uint8_t b[64], v[2] = { 4, 0 };
		ssize_t k;

		CHECK(socketpair(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK, 0, sv) == 0, "socketpair");
		d.fd = sv[0];
		CHECK(dev_send(&d, 0x1D, v, 2) < 0 && dev_send(&d, 0x40, v, 2) < 0,
		      "0x1D and DSP types refused on send");
		CHECK(dev_send(&d, 0x1C, v, 2) == 0 && dev_send(&d, T_CMD, v, 2) == 0,
		      "host types 0x1C and 0x05 sent");
		k = read(sv[1], b, sizeof(b));
		CHECK(k == 24 && b[4] == 0x1C && b[16] == 0x05, "only the two host frames on the wire");
		close(sv[0]);
		close(sv[1]);
	}
}

/* ---------------- LNAV ---------------- */
static struct eph test_eph(void)
{
	struct eph e = { 0 };

	e.valid = 1; e.prn = 7; e.week = 2448; e.iodc = 0x15A; e.iode = 0x5A; e.ura = 2;
	e.toe = e.toc = 345600; e.sqrta = 5153.71; e.e = 0.0123; e.i0 = 0.97; e.omg0 = -2.1;
	e.w = 0.8; e.m0 = 1.3; e.dn = 4.7e-9; e.omgd = -8.1e-9; e.idot = -3e-10;
	e.crs = -45.3; e.crc = 260.2; e.cuc = -2.1e-6; e.cus = 7.3e-6; e.cic = 1.2e-7;
	e.cis = -6e-8; e.af0 = -1.234e-4; e.af1 = -3.2e-12; e.af2 = 0; e.tgd = -1.1e-8;
	return e;
}

static void test_lnav(void)
{
	struct eph e = test_eph(), *g;
	uint32_t raw[3][10], d[10], w;
	struct navstore ns;
	int j, ok;

	/* parity: made words pass; any single flipped bit fails */
	for (j = 0, ok = 1; j < 200; j++) {
		uint32_t dd = rnd() & 0xffffff;
		int a = (int)(rnd() & 1), b = (int)(rnd() & 1), bit;

		w = lnav_word_make(dd, a, b, 0);
		ok &= lnav_word_ok(w, a, b) && lnav_word_data(w, b) == dd;
		bit = (int)(rnd() % 30);
		ok &= !lnav_word_ok(w ^ (1u << bit), a, b);
	}
	CHECK(ok, "word parity");
	w = lnav_word_make(0x123456, 1, 0, 1);
	CHECK((w & 3) == 0 && lnav_word_ok(w, 1, 0), "solved bits give D29 = D30 = 0");

	navstore_init(&ns);
	ns.last_week = 2440;
	lnav_encode_eph(&e, 57600, raw);
	for (j = 0, ok = 1; j < 3; j++) {
		ok &= lnav_subframe_data(raw[j], d) == 0 && lnav_subframe_id(d) == j + 1;
		ok &= lnav_decode(&ns, 7, d) == j + 1;
		if (j == 0)
			ok &= lnav_tow(d) == 57600;
	}
	CHECK(ok, "subframes 1-3 parity and ids");
	g = &ns.eph[7];
	CHECK(g->valid && g->week == 2448 && g->iode == 0x5A && g->iodc == 0x15A && g->toe == 345600,
	      "ephemeris ids and week");
	CHECK(fabs(g->sqrta - e.sqrta) < 1e-5 && fabs(g->e - e.e) < 1e-9 &&
	      fabs(g->m0 - e.m0) < 2e-9 && fabs(g->omg0 - e.omg0) < 2e-9 &&
	      fabs(g->i0 - e.i0) < 2e-9 && fabs(g->w - e.w) < 2e-9 &&
	      fabs(g->crc - e.crc) < 0.02 && fabs(g->af0 - e.af0) < 1e-9 &&
	      fabs(g->omgd - e.omgd) < 1e-12 && fabs(g->tgd - e.tgd) < 1e-9 &&
	      fabs(g->idot - e.idot) < 1e-12, "ephemeris values within quantization");

	/* inverted bit stream (180 degrees) still decodes */
	for (j = 0; j < 10; j++)
		raw[1][j] ^= 0x3fffffff;
	CHECK(lnav_subframe_data(raw[1], d) == 0 && lnav_subframe_id(d) == 2, "inverted subframe");
	raw[1][4] ^= 1 << 9;
	CHECK(lnav_subframe_data(raw[1], d) != 0, "a bit error fails parity");

	/* an IODE change half-way keeps the old set */
	{
		struct eph e2 = e;
		uint32_t r2[3][10];

		e2.iode = 0x5B;
		e2.iodc = 0x15B;
		e2.m0 = 0.5;
		lnav_encode_eph(&e2, 57700, r2);
		lnav_subframe_data(r2[1], d);
		lnav_decode(&ns, 7, d);
		CHECK(ns.eph[7].iode == 0x5A, "mixed IODE set ignored");
		lnav_subframe_data(r2[2], d);
		lnav_decode(&ns, 7, d);
		lnav_subframe_data(r2[0], d);
		lnav_decode(&ns, 7, d);
		CHECK(ns.eph[7].iode == 0x5B && fabs(ns.eph[7].m0 - 0.5) < 1e-8, "new set taken");
	}
	/* almanac, iono/UTC pages */
	{
		struct alm a = { 0 };
		struct iono io = { 1, { 1.1176e-8, 7.4506e-9, -5.9605e-8, -5.9605e-8 },
				   { 90112, 0, -196608, -65536 } };
		struct utcp u = { 1, -9.3e-10, -1.7e-15, 405504, 200, 18, 137, 7, 18 };
		uint32_t r[10];

		a.prn = 30; a.e = 0.0071; a.toa = 405504; a.i = 0.958; a.omgd = -8.0e-9;
		a.health = 0; a.sqrta = 5153.6; a.omg0 = 1.9; a.w = -1.1; a.m0 = 2.7;
		a.af0 = 3.1e-4; a.af1 = -3.6e-12;
		lnav_encode_alm(&a, 4, 57600, r);
		CHECK(lnav_subframe_data(r, d) == 0 && lnav_decode(&ns, 3, d) == 4, "almanac page");
		CHECK(ns.alm[30].valid && fabs(ns.alm[30].sqrta - a.sqrta) < 1e-3 &&
		      fabs(ns.alm[30].i - a.i) < 1e-5 && fabs(ns.alm[30].m0 - a.m0) < 1e-6 &&
		      fabs(ns.alm[30].af0 - a.af0) < 1e-6, "almanac values");
		lnav_encode_iono(&io, &u, 57601, r);
		CHECK(lnav_subframe_data(r, d) == 0 && lnav_decode(&ns, 3, d) == 4, "page 18");
		CHECK(ns.iono.valid && fabs(ns.iono.a[0] - io.a[0]) < 1e-9 &&
		      ns.iono.b[2] == io.b[2] && ns.utc.dtls == 18 && ns.utc.wnlsf == 137 &&
		      fabs(ns.utc.a0 - u.a0) < 1e-9, "iono and UTC values");
	}
}

/* ---------------- orbit, corrections ---------------- */
static void test_orbit(void)
{
	struct eph e = test_eph();
	struct gtime t = { 2448, 345600 + 1234.5 };
	double p[3], v[3], dts, A, n, M, E, nu, r, pr[3];
	int k;

	/* a pure Kepler orbit against an independent rotation-matrix form */
	e.dn = e.omgd = e.idot = e.crs = e.crc = e.cuc = e.cus = e.cic = e.cis = 0;
	eph_satpos(&e, t, p, &dts);
	A = e.sqrta * e.sqrta;
	n = sqrt(GM_GPS / (A * A * A));
	M = e.m0 + n * 1234.5;
	for (E = M, k = 0; k < 50; k++)
		E = M + e.e * sin(E);
	nu = 2 * atan(sqrt((1 + e.e) / (1 - e.e)) * tan(E / 2));
	r = A * (1 - e.e * cos(E));
	{
		double O = e.omg0 + (0 - OMEGA_E) * 1234.5 - OMEGA_E * e.toe, i = e.i0, w = e.w;
		double xp = r * cos(nu), yp = r * sin(nu);
		double R[3][2] = {
			{ cos(O) * cos(w) - sin(O) * sin(w) * cos(i), -cos(O) * sin(w) - sin(O) * cos(w) * cos(i) },
			{ sin(O) * cos(w) + cos(O) * sin(w) * cos(i), -sin(O) * sin(w) + cos(O) * cos(w) * cos(i) },
			{ sin(w) * sin(i), cos(w) * sin(i) },
		};

		for (k = 0; k < 3; k++)
			pr[k] = R[k][0] * xp + R[k][1] * yp;
	}
	CHECK(fabs(p[0] - pr[0]) < 1e-4 && fabs(p[1] - pr[1]) < 1e-4 && fabs(p[2] - pr[2]) < 1e-4,
	      "Kepler orbit matches the rotation-matrix form (%.6f %.6f %.6f)", p[0] - pr[0],
	      p[1] - pr[1], p[2] - pr[2]);
	CHECK(fabs(dts - (e.af0 + e.af1 * 1234.5 + F_REL * e.e * e.sqrta * sin(E) - e.tgd)) < 1e-15,
	      "satellite clock with the relativistic term");
	e = test_eph();
	eph_satposvel(&e, t, p, v, NULL, NULL);
	r = sqrt(p[0] * p[0] + p[1] * p[1] + p[2] * p[2]);
	CHECK(r > 2.6e7 && r < 2.68e7, "orbit radius %.0f", r);
	r = sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
	CHECK(r > 2500 && r < 4000, "ECEF speed %.0f m/s", r);

	{
		struct iono io = { 1, { 1.1176e-8, 7.4506e-9, -5.9605e-8, -5.9605e-8 },
				   { 90112, 0, -196608, -65536 } };
		double llh[3] = { 0.8, 0.3, 100 }, night, day, lt, ll[3], back[3];

		/* local time 02:00 -> the 5 ns night floor at the zenith */
		lt = 2 * 3600 - 4.32e4 * (0.3 / GPS_PI);
		night = iono_klobuchar(&io, llh, 0, M_PI / 2, fmod(lt + 86400, 86400));
		CHECK(fabs(night - CLIGHT * 5e-9 * (1 + 16 * pow(0.03, 3))) < 0.02,
		      "Klobuchar night floor %.3f m", night);
		lt = 14 * 3600 - 4.32e4 * (0.3 / GPS_PI);
		day = iono_klobuchar(&io, llh, 0, M_PI / 2, lt);
		CHECK(day > night + 0.5, "Klobuchar day %.2f m > night", day);
		CHECK(iono_klobuchar(&io, llh, 0, 0.1, lt) > 2 * day, "Klobuchar grows at low elevation");
		llh[2] = 0;
		r = tropo_delay(llh, M_PI / 2);
		CHECK(r > 2.2 && r < 2.6, "zenith troposphere %.3f m", r);
		CHECK(tropo_delay(llh, 10 * M_PI / 180) > 5 * r, "troposphere mapping");
		ll[0] = -0.6; ll[1] = 2.5; ll[2] = 1234.5;
		llh2ecef(ll, p);
		ecef2llh(p, back);
		CHECK(fabs(back[0] - ll[0]) < 1e-11 && fabs(back[1] - ll[1]) < 1e-11 &&
		      fabs(back[2] - ll[2]) < 1e-4, "geodetic round trip");
	}
}

/* ---------------- PVT ---------------- */
static double dist3(const double a[3], const double b[3])
{
	return sqrt((a[0] - b[0]) * (a[0] - b[0]) + (a[1] - b[1]) * (a[1] - b[1]) +
		    (a[2] - b[2]) * (a[2] - b[2]));
}

static void test_pvt(void)
{
	double llh[3] = { -33.9 * M_PI / 180, 151.2 * M_PI / 180, 42.0 };   /* made up */
	struct gtime t0 = { 2448, 302400 + 7 }, trx;
	struct sim s;
	struct navstore ns;
	struct obs o[MAX_OBS];
	struct fix fx;
	int n, i, ok, worst = 0;
	double err, maxerr = 0, verr;

	sim_init(&s, llh, t0, 99);
	navstore_init(&ns);
	memcpy(ns.eph, s.eph, sizeof(s.eph));
	ns.iono = s.iono;
	s.v[0] = 12.5; s.v[1] = -7.25; s.v[2] = 0.5;
	for (i = 0; i < 40; i++) {
		struct gtime t = gt_add(t0, i * 450.0);
		double r[3], dt;
		int k;

		n = sim_epoch(&s, t, o, MAX_OBS, &trx);
		ok = pvt_solve(o, n, trx, &ns, NULL, 0, &fx);
		dt = gt_diff(t, (struct gtime){ s.eph[1].week, s.eph[1].toe });
		for (k = 0; k < 3; k++)
			r[k] = s.r[k] + s.v[k] * dt;
		err = ok ? dist3(fx.pos, r) : 1e9;
		verr = ok ? dist3(fx.vel, s.v) : 1e9;
		if (err > maxerr) {
			maxerr = err;
			worst = i;
		}
		CHECK(ok && n >= 5, "epoch %d: fix with %d satellites", i, n);
		CHECK(err < 0.01, "epoch %d: noise-free position error %.4f m", i, err);
		CHECK(verr < 0.02, "epoch %d: velocity error %.4f m/s", i, verr);
		CHECK(fabs(fx.bias - (s.bias + s.drift * dt)) < 0.01 && fabs(fx.drift - s.drift) < 0.02,
		      "epoch %d: clock %.4f drift %.4f", i, fx.bias - (s.bias + s.drift * dt),
		      fx.drift - s.drift);
		CHECK(fabs(gt_diff(fx.t, t)) < 1e-10, "epoch %d: time of fix", i);
		CHECK(fx.pdop > 0.8 && fx.pdop < 10 && fx.hdop <= fx.pdop, "epoch %d: DOP", i);
	}
	printf("pvt: noise-free worst position error %.5f m (epoch %d)\n", maxerr, worst);

	/* noisy: 3 m pseudorange noise */
	s.noise = 3.0;
	for (i = 0, maxerr = 0; i < 40; i++) {
		struct gtime t = gt_add(t0, i * 300.0);
		double r[3], dt = gt_diff(t, (struct gtime){ s.eph[1].week, s.eph[1].toe });
		int k;

		n = sim_epoch(&s, t, o, MAX_OBS, &trx);
		ok = pvt_solve(o, n, trx, &ns, NULL, 0, &fx);
		for (k = 0; k < 3; k++)
			r[k] = s.r[k] + s.v[k] * dt;
		err = ok ? dist3(fx.pos, r) : 1e9;
		if (err > maxerr) {
			maxerr = err;
			worst = i;
			verr = fx.pdop;
		}
	}
	printf("pvt: noisy worst at epoch %d, PDOP %.1f\n", worst, verr);
	CHECK(maxerr < 30, "noisy (3 m): worst position error %.1f m", maxerr);
	printf("pvt: 3 m noise, worst position error %.2f m over 40 epochs\n", maxerr);

	/* RAIM-lite: one satellite 400 m off is found and left out */
	s.noise = 0;
	s.v[0] = s.v[1] = s.v[2] = 0;
	n = sim_epoch(&s, t0, o, MAX_OBS, &trx);
	o[2].pr += 400;
	ok = pvt_solve(o, n, trx, &ns, NULL, 0, &fx);
	CHECK(n >= 6 && ok && fx.excluded == o[2].prn && dist3(fx.pos, s.r) < 0.01,
	      "RAIM-lite left out PRN %d (wanted %d), error %.3f", fx.excluded, o[2].prn,
	      ok ? dist3(fx.pos, s.r) : -1);
	ok = pvt_solve(o, n, trx, &ns, NULL, PVT_NO_RAIM, &fx);
	CHECK(!ok || dist3(fx.pos, s.r) > 10, "without RAIM the bad satellite pulls the fix");

	/* no ephemeris: no fix; three satellites: no fix */
	{
		struct navstore empty;

		navstore_init(&empty);
		CHECK(!pvt_solve(o, n, trx, &empty, NULL, 0, &fx), "no ephemeris, no fix");
		CHECK(!pvt_solve(o, 3, trx, &ns, NULL, 0, &fx), "three satellites, no fix");
	}
}

/* ---------------- NMEA ---------------- */
static void test_nmea(void)
{
	int y, mo, d, h, mi, n, i;
	double s;
	struct fix fx;
	char out[16][NMEA_MAX + 3];

	gps2utc((struct gtime){ 0, 0 }, 0, &y, &mo, &d, &h, &mi, &s);
	CHECK(y == 1980 && mo == 1 && d == 6 && h == 0 && mi == 0 && s == 0, "GPS epoch");
	gps2utc((struct gtime){ 1024, 0 }, 0, &y, &mo, &d, &h, &mi, &s);
	CHECK(y == 1999 && mo == 8 && d == 22, "first week rollover %d-%d-%d", y, mo, d);
	gps2utc((struct gtime){ 2048, 18 + 3661.5 }, 18, &y, &mo, &d, &h, &mi, &s);
	CHECK(y == 2019 && mo == 4 && d == 7 && h == 1 && mi == 1 && fabs(s - 1.5) < 1e-9,
	      "second rollover and leap seconds");

	memset(&fx, 0, sizeof(fx));
	fx.valid = 1;
	fx.t = (struct gtime){ 2448, 400000.25 };
	fx.llh[0] = -(12 + 34.56789 / 60) * M_PI / 180;
	fx.llh[1] = (123 + 4.5 / 60) * M_PI / 180;
	fx.llh[2] = 56.7;
	fx.has_vel = 1;
	fx.enu_vel[0] = 3;
	fx.enu_vel[1] = 4;
	fx.nused = 9;
	for (i = 0; i < 9; i++)
		fx.used[i] = i + 3;
	fx.pdop = 1.9; fx.hdop = 1.1; fx.vdop = 1.5;
	fx.nview = 11;
	for (i = 0; i < 11; i++) {
		fx.view[i].prn = i + 3;
		fx.view[i].el = 0.1 * i;
		fx.view[i].az = 0.5 * i;
		fx.view[i].cn0 = 30 + i;
	}
	n = nmea_epoch(&fx, 18, out, 16);
	CHECK(n == 6, "GGA RMC GSA + 3 GSV: %d", n);
	for (i = 0; i < n; i++) {
		size_t L = strlen(out[i]);
		int commas = 0;
		char *c;

		CHECK(L >= 2 && L - 2 <= NMEA_MAX && !strcmp(out[i] + L - 2, "\r\n"), "line length/CRLF");
		out[i][L - 2] = 0;
		CHECK(nmea_checksum_ok(out[i]), "checksum: %s", out[i]);
		for (c = out[i]; *c; c++)
			commas += *c == ',';
		if (!strncmp(out[i], "$GPGGA", 6))
			CHECK(commas == 14 && strstr(out[i], ",1234.56789,S,12304.50000,E,1,09,1.1,56.7,M,"),
			      "GGA: %s", out[i]);
		if (!strncmp(out[i], "$GPRMC", 6))
			CHECK(commas == 12 && strstr(out[i], ",A,1234.56789,S,") &&
			      strstr(out[i], ",9.72,36.9,"), "RMC: %s", out[i]);
		if (!strncmp(out[i], "$GPGSA", 6))
			CHECK(commas == 17, "GSA: %s", out[i]);
		if (!strncmp(out[i], "$GPGSV", 6))
			CHECK(!strncmp(out[i], "$GPGSV,3,", 9), "GSV: %s", out[i]);
	}
	fx.valid = 0;
	n = nmea_epoch(&fx, 18, out, 16);
	CHECK(n >= 3 && strstr(out[0], ",0,00,") && strstr(out[1], ",V,"), "no-fix sentences");
}

/* ---------------- state file ---------------- */
static void test_state(const char *dir)
{
	char path[600];
	struct nav a, b;
	struct gtime now = unix2gps((double)time(NULL));
	struct eph e = test_eph();

	snprintf(path, sizeof(path), "%s/state", dir);
	nav_init(&a);
	e.week = now.week;
	e.toe = floor(now.tow / 16) * 16;
	a.ns.eph[7] = e;
	e.prn = 9;
	e.toe = fmod(e.toe + 6 * 3600, WEEK_S);      /* 6 h away: dropped on load */
	a.ns.eph[9] = e;
	a.have_pos = 1;
	a.last_pos[0] = 1e6; a.last_pos[1] = -5e6; a.last_pos[2] = 3.5e6;
	a.have_drift = 1;
	a.drift = 12.5;
	a.ns.iono.valid = 1;
	a.ns.iono.a[0] = 1e-8;
	CHECK(state_save(&a, path) == 0, "state saved");
	{
		struct stat st;

		CHECK(stat(path, &st) == 0 && (st.st_mode & 0777) == 0600, "state file 0600");
	}
	nav_init(&b);
	CHECK(state_load(&b, path, now) == 1, "one fresh ephemeris loaded");
	CHECK(b.ns.eph[7].valid && !b.ns.eph[9].valid && b.ns.eph[7].m0 == a.ns.eph[7].m0 &&
	      b.have_pos && b.last_pos[1] == -5e6 && b.have_drift && b.ns.iono.valid,
	      "state contents");
	nav_init(&b);
	state_load(&b, path, gt_add(now, 40 * 86400.0));
	CHECK(!b.have_pos && !b.have_drift && !b.ns.eph[7].valid, "state expiry");
	unlink(path);
}

int main(int argc, char **argv)
{
	test_sha();
	test_frame();
	test_fuzz();
	test_boot();
	test_lnav();
	test_orbit();
	test_pvt();
	test_nmea();
	test_state(argc > 1 ? argv[1] : ".");
	printf("unit tests: %d checks, %d failed\n", checks, fails);
	return fails != 0;
}

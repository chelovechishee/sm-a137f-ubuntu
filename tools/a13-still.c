// SPDX-License-Identifier: GPL-2.0-only
/*
 * a13-still: a full-resolution photo from one raw frame of the camera.
 *
 *   a13-still [-q QUALITY] [-v] [--keep] IN.a13raw OUT.jpg
 *
 * The input is what libcamera's soft ISP (+a13.4) writes on a request to
 * $XDG_RUNTIME_DIR/a13-camera/still.sock: a text header of 4096 bytes
 * ("A13RAW 1", then key=value lines: width, height, stride, order, bits,
 * packing, black, gains, ccm_enabled, ccm, gamma, contrast_exp,
 * orientation, optional pdaf_clean) and the raw Bayer frame as the capture
 * device wrote it.
 * The header carries the viewfinder's own parameters of that frame, so
 * the photo has the viewfinder's colours and tone, at full resolution:
 *
 *   1. unpack (MediaTek packed, CSI-2 packed or 16-bit), subtract the
 *      black level, white balance gains: linear values, 1.0 = the
 *      viewfinder's white; the sensor's focus (PDAF) pixels found (4 in
 *      every 8x8 tile), the other places of the 8x8 tile evened out from
 *      the frame itself (phase_equalise), the focus pixels filled in from
 *      their neighbours (pdaf_fill), red and blue kept at the colour the
 *      viewfinder showed;
 *   2. noise model sigma^2 = a*x + b of the green pixels, from the frame
 *      itself (median absolute second differences in brightness bins);
 *   3. demosaic: green by gradient-weighted horizontal/vertical
 *      interpolation with a Laplacian correction, red and blue as
 *      colour differences to green (diagonals weighted the same way);
 *   4. chroma noise: the colour differences at a quarter of the size,
 *      smoothed by a joint bilateral filter (colour and luma distances in
 *      units of their noise); at full size only the chroma detail above
 *      the noise is kept (soft threshold);
 *   5. luma noise: a light self-guided filter (5x5), its strength from
 *      the noise model;
 *   6. colour matrix (when the ISP had one), highlights near the sensor's
 *      clip turned towards white, the viewfinder's tone curve (S-curve by
 *      contrast_exp, then x^gamma) in float;
 *   7. unsharp mask on the luma (Gaussian, sigma 1) with a threshold at
 *      the noise level of each pixel;
 *   8. the pixels rotated as the EXIF orientation says (the photo is
 *      upright, Orientation 1), JPEG with a small EXIF block, written to
 *      a temporary file and renamed. The input is deleted unless --keep.
 *
 * Work is done in stripes of rows by one thread per CPU.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#include <jpeglib.h>

#define HEADER_SIZE 4096
#define PAD 4			/* border of the CFA plane, in pixels */
#define STRIPE 48		/* output rows per work item */
#define MARGIN 8		/* rows around a stripe: luma filter 4 + blur 3, even */
#define TONE_N 4096

struct header {
	int width, height, stride, bits;
	char order[8], packing[16];
	float black[3], gains[3];
	int ccm_enabled;
	float ccm[9];
	float gamma, contrast;
	int orientation;
	int pdaf_clean;		/* the viewfinder leaves out focus pixels */
};

struct options {
	int quality;
	int verbose;
	int keep;
	int bilinear;		/* test: plain bilinear demosaic */
	int no_denoise;		/* test */
	int no_sharpen;		/* test */
	float sharpen;
	float luma_nr, chroma_nr;
};

static struct options opt = {
	.quality = 92, .sharpen = 0.8f, .luma_nr = 1.0f, .chroma_nr = 1.0f,
};

static double now(void)
{
	struct timespec ts;

	clock_gettime(CLOCK_MONOTONIC, &ts);
	return ts.tv_sec + ts.tv_nsec * 1e-9;
}

static void die(const char *fmt, ...)
{
	va_list ap;

	va_start(ap, fmt);
	fputs("a13-still: ", stderr);
	vfprintf(stderr, fmt, ap);
	fputc('\n', stderr);
	va_end(ap);
	exit(1);
}

static void *xalloc(size_t n)
{
	void *p = aligned_alloc(64, (n + 63) & ~(size_t)63);

	if (!p)
		die("out of memory (%zu bytes)", n);
	return p;
}

static inline float clampf(float v, float lo, float hi)
{
	return v < lo ? lo : v > hi ? hi : v;
}

/* ---- the input ---- */

static int parse_floats(const char *s, float *v, int n)
{
	char *end;

	for (int i = 0; i < n; i++) {
		v[i] = strtof(s, &end);
		if (end == s)
			return -1;
		s = end;
	}
	return 0;
}

static void parse_header(const char *text, struct header *h)
{
	char line[512];
	const char *p = text, *e;

	memset(h, 0, sizeof(*h));
	h->gains[0] = h->gains[1] = h->gains[2] = 1.0f;
	h->gamma = 1.0f / 2.2f;
	h->contrast = 1.0f;
	h->orientation = 1;
	h->bits = 10;

	if (strncmp(text, "A13RAW 1\n", 9))
		die("not an A13RAW 1 file");

	while (p < text + HEADER_SIZE && *p) {
		e = memchr(p, '\n', text + HEADER_SIZE - p);
		if (!e)
			break;
		size_t n = e - p < (long)sizeof(line) - 1 ? (size_t)(e - p) : sizeof(line) - 1;
		memcpy(line, p, n);
		line[n] = 0;
		p = e + 1;

		char *v = strchr(line, '=');
		if (!v)
			continue;
		*v++ = 0;
		if (!strcmp(line, "width"))
			h->width = atoi(v);
		else if (!strcmp(line, "height"))
			h->height = atoi(v);
		else if (!strcmp(line, "stride"))
			h->stride = atoi(v);
		else if (!strcmp(line, "bits"))
			h->bits = atoi(v);
		else if (!strcmp(line, "order"))
			snprintf(h->order, sizeof(h->order), "%s", v);
		else if (!strcmp(line, "packing"))
			snprintf(h->packing, sizeof(h->packing), "%s", v);
		else if (!strcmp(line, "black"))
			parse_floats(v, h->black, 3);
		else if (!strcmp(line, "gains"))
			parse_floats(v, h->gains, 3);
		else if (!strcmp(line, "ccm_enabled"))
			h->ccm_enabled = atoi(v);
		else if (!strcmp(line, "ccm"))
			parse_floats(v, h->ccm, 9);
		else if (!strcmp(line, "gamma"))
			h->gamma = strtof(v, NULL);
		else if (!strcmp(line, "contrast_exp"))
			h->contrast = strtof(v, NULL);
		else if (!strcmp(line, "orientation"))
			h->orientation = atoi(v);
		else if (!strcmp(line, "pdaf_clean"))
			h->pdaf_clean = atoi(v);
	}

	if (h->width < 64 || h->height < 64 || h->width > 16384 || h->height > 16384 ||
	    (h->width | h->height) & 3)
		die("bad size %dx%d", h->width, h->height);
	if (h->orientation < 1 || h->orientation > 8)
		h->orientation = 1;
	if (h->bits < 8 || h->bits > 16)
		die("bad bit depth %d", h->bits);
	for (int c = 0; c < 3; c++) {
		if (!(h->gains[c] > 0.05f && h->gains[c] < 20.0f))
			h->gains[c] = 1.0f;
		if (!(h->black[c] >= 0.0f && h->black[c] < 0.5f))
			h->black[c] = 0.0f;
	}
	if (!(h->gamma > 0.05f && h->gamma <= 2.0f))
		h->gamma = 1.0f / 2.2f;
	if (!(h->contrast > 0.1f && h->contrast < 10.0f))
		h->contrast = 1.0f;
}

/* ---- shared state ---- */

static struct header hdr;
static int W, H, PW;		/* size; padded row length of the CFA plane */
static int pattern[2][2];	/* colour (0 R, 1 G, 2 B) at [y & 1][x & 1] */
static const uint8_t *raw;
static float *cfa;		/* (W + 2 PAD) x (H + 2 PAD), linear, balanced */
static float clip[3];		/* the sensor's clip per channel, in cfa units */
static float noise_a, noise_b;	/* green: sigma^2 = a x + b */
static float matrix[9];		/* after white balance; identity without ccm */
static int use_matrix;
static float tone[TONE_N + 2], tone_slope[TONE_N + 2];

/* quarter size chroma */
static int QW, QH;
static float *qy, *qc1, *qc2, *qd1, *qd2;

/* output */
static int OW, OH;
static uint8_t *out;

static inline float *cfa_row(int y)
{
	return cfa + (size_t)(y + PAD) * PW + PAD;
}

static inline float noise_var(float x)
{
	float v = noise_a * (x > 0 ? x : 0) + noise_b;

	return v > 1e-10f ? v : 1e-10f;
}

/* ---- a simple pool: run fn(i) for i in 0..n-1 on all CPUs ---- */

static int nthreads;
static struct {
	void (*fn)(int item, int thread);
	int n;
	int next;
} job;

static void *worker(void *arg)
{
	int thread = (int)(intptr_t)arg;
	int i;

	while ((i = __atomic_fetch_add(&job.next, 1, __ATOMIC_RELAXED)) < job.n)
		job.fn(i, thread);
	return NULL;
}

static void run(void (*fn)(int, int), int n)
{
	pthread_t t[64];
	int k = nthreads < n ? nthreads : n;

	job.fn = fn;
	job.n = n;
	job.next = 0;
	for (int i = 1; i < k; i++)
		if (pthread_create(&t[i], NULL, worker, (void *)(intptr_t)i))
			die("pthread_create failed");
	worker((void *)0);
	for (int i = 1; i < k; i++)
		pthread_join(t[i], NULL);
}

/* ---- 1. unpack ---- */

static float lin_scale[3], lin_black[3];

static void unpack_rows(int item, int thread)
{
	(void)thread;
	int y0 = item * 16, y1 = y0 + 16 < H ? y0 + 16 : H;
	float maxval = (float)((1 << hdr.bits) - 1);
	int mode = !strcmp(hdr.packing, "mtisp") ? 0 : !strcmp(hdr.packing, "csi2") ? 1 : 2;

	for (int y = y0; y < y1; y++) {
		const uint8_t *s = raw + (size_t)y * hdr.stride;
		float *d = cfa_row(y);
		int c0 = pattern[y & 1][0], c1 = pattern[y & 1][1];
		float s0 = lin_scale[c0] / maxval, s1 = lin_scale[c1] / maxval;
		float b0 = lin_black[c0], b1 = lin_black[c1];

		if (mode == 0) {
			/* 4 pixels in 5 bytes, least significant bits first */
			for (int x = 0; x < W; x += 4, s += 5) {
				unsigned v0 = s[0] | (s[1] & 3) << 8;
				unsigned v1 = s[1] >> 2 | (s[2] & 0xf) << 6;
				unsigned v2 = s[2] >> 4 | (s[3] & 0x3f) << 4;
				unsigned v3 = s[3] >> 6 | s[4] << 2;

				d[x] = v0 * s0 - b0;
				d[x + 1] = v1 * s1 - b1;
				d[x + 2] = v2 * s0 - b0;
				d[x + 3] = v3 * s1 - b1;
			}
		} else if (mode == 1) {
			/* 4 pixels: 4 high bytes, then the 2-bit remainders */
			for (int x = 0; x < W; x += 4, s += 5) {
				d[x] = ((unsigned)s[0] << 2 | (s[4] & 3)) * s0 - b0;
				d[x + 1] = ((unsigned)s[1] << 2 | (s[4] >> 2 & 3)) * s1 - b1;
				d[x + 2] = ((unsigned)s[2] << 2 | (s[4] >> 4 & 3)) * s0 - b0;
				d[x + 3] = ((unsigned)s[3] << 2 | s[4] >> 6) * s1 - b1;
			}
		} else {
			for (int x = 0; x < W; x += 2) {
				d[x] = (s[2 * x] | s[2 * x + 1] << 8) * s0 - b0;
				d[x + 1] = (s[2 * x + 2] | s[2 * x + 3] << 8) * s1 - b1;
			}
		}

	}
}

static int cmpf(const void *a, const void *b)
{
	float x = *(const float *)a, y = *(const float *)b;

	return x < y ? -1 : x > y;
}

/*
 * Focus (PDAF) pixels. The S5KJN1's binned mode has, in every 8 x 8 tile,
 * two red and two blue places whose pixels see about the light of a green
 * pixel (phase-detection pixels): measured on raw frames, 1.45-1.65 times
 * their red neighbours and 1.7-1.8 times their blue ones, everywhere in
 * the frame. Left in, they make a grid of bright dots every 4 pixels
 * after the demosaic (up to 26 levels of 255 peak to peak). The other
 * places of the tile agree within 2.5 %.
 *
 * So: the layout is found in the frame (the sensor's layout for this
 * Bayer order, or one of its flips; the order's own when the frame does
 * not tell), the 60 other places of the 8 x 8 tile are evened out per
 * block of 128 x 128 pixels from the frame itself, and the focus pixels
 * are replaced by a directional colour-difference interpolation from
 * their neighbours.
 *
 * Colour: the viewfinder bins the focus pixels in with the rest, and the
 * IPA's grey world counts them too, so what the person saw has a little
 * more red and blue than the frame's ordinary pixels. The photo keeps
 * the viewfinder's colour: red and blue are scaled by (mean of all their
 * pixels) / (mean without the focus pixels), measured on the frame.
 * A header line "pdaf_clean=1" (a viewfinder that already leaves them
 * out) turns that off.
 */
#define TL 8			/* the tile */
#define NP (TL * TL)
#define PB 16			/* tiles per block side (128 pixels) */

/* the layout in sensor GRBG order: red (0,1) (4,7), blue (3,2) (7,4) */
static const int pd_grbg[4][2] = { { 0, 1 }, { 4, 7 }, { 3, 2 }, { 7, 4 } };
static int pd_place[NP];	/* 1: a focus pixel's place in the tile */
static int pd_found;		/* the layout from the frame (not the default) */
static float pd_k[3] = { 1, 1, 1 };	/* colour kept as the viewfinder's */

static inline int place_colour(int i)
{
	return pattern[(i / TL) & 1][i & 1];
}

/* layout l: 0 as is, 1 flipped across, 2 flipped down, 3 both */
static void pd_layout(int l, int *pl)
{
	memset(pl, 0, NP * sizeof(int));
	for (int k = 0; k < 4; k++) {
		int y = pd_grbg[k][0], x = pd_grbg[k][1];
		if (l & 1)
			x = TL - 1 - x;
		if (l & 2)
			y = TL - 1 - y;
		pl[y * TL + x] = 1;
	}
}

/*
 * Which layout: per place, the median of |log(pixel / mean of its four
 * same-colour neighbours)| over tiles in the middle range; a layout's
 * score is its places' mean less the other red and blue places' mean.
 */
static void pdaf_detect(void)
{
	static const char *orders[] = { "GRBG", "RGGB", "BGGR", "GBRG" };
	int def = 0, n = 0;
	float *v = xalloc((size_t)NP * 4096 * sizeof(float));
	int cnt[NP] = { 0 };
	float med[NP] = { 0 };

	for (int i = 0; i < 4; i++)
		if (!strcmp(hdr.order, orders[i]))
			def = i;
	for (int ty = 1; ty < H / TL - 1; ty += 3)
		for (int tx = 1 + ty % 5; tx < W / TL - 1; tx += 5) {
			for (int i = 0; i < NP; i++) {
				int y = ty * TL + i / TL, x = tx * TL + i % TL;
				if (place_colour(i) == 1 || cnt[i] >= 4096)
					continue;
				const float *r = cfa_row(y);
				float c = r[x];
				float m = 0.25f * (r[x - 2] + r[x + 2] + cfa_row(y - 2)[x] +
						   cfa_row(y + 2)[x]);
				int col = place_colour(i);
				if (m < 0.03f * clip[col] || m > 0.5f * clip[col] || c <= 0)
					continue;
				v[(size_t)i * 4096 + cnt[i]++] = fabsf(logf(c / m));
			}
			n++;
		}
	for (int i = 0; i < NP; i++) {
		if (cnt[i] < 50)
			continue;
		qsort(v + (size_t)i * 4096, cnt[i], sizeof(float), cmpf);
		med[i] = v[(size_t)i * 4096 + cnt[i] / 2];
	}
	free(v);

	float best = -1;
	int bl = def;
	for (int l = 0; l < 4; l++) {
		int pl[NP];
		float a = 0, b = 0;
		int na = 0, nb = 0;
		pd_layout(l, pl);
		/* a flip across or down alone puts them on greens: not this order */
		int green = 0;
		for (int i = 0; i < NP; i++)
			green |= pl[i] && place_colour(i) == 1;
		if (green)
			continue;
		for (int i = 0; i < NP; i++) {
			if (place_colour(i) == 1)
				continue;
			if (pl[i]) {
				a += med[i];
				na++;
			} else {
				b += med[i];
				nb++;
			}
		}
		float s = a / na - b / nb;
		if (opt.verbose > 1)
			fprintf(stderr, "focus pixel layout %d: score %.3f\n", l, s);
		if (s > best) {
			best = s;
			bl = l;
		}
	}
	/* the order's own layout when the frame says too little */
	pd_found = best > 0.08f;
	/* the Bayer order of a flipped readout is the same flip of GRBG */
	pd_layout(pd_found ? bl : def, pd_place);
	(void)n;
}

static double *phase_sum;	/* [block][NP] */
static long *phase_n;
static float *phase_gain;
static int pbx, pby;

static inline int tile_means(const float *const r[TL], int tx, float m[3])
{
	int k[3] = { 0, 0, 0 };

	m[0] = m[1] = m[2] = 0;
	for (int i = 0; i < NP; i++) {
		if (pd_place[i])
			continue;
		int c = place_colour(i);
		m[c] += r[i / TL][TL * tx + i % TL];
		k[c]++;
	}
	for (int c = 0; c < 3; c++)
		m[c] /= k[c];
	return 0;
}

/* one row of blocks */
static void phase_stats(int item, int thread)
{
	(void)thread;
	/*
	 * A tile is taken by its mean per colour, never by its pixels: a
	 * test on each pixel would favour tiles where the brighter places
	 * happen to be low, and hide the very difference measured.
	 */
	for (int ty = item * PB; ty < (item + 1) * PB && ty < H / TL; ty++) {
		const float *r[TL];
		for (int j = 0; j < TL; j++)
			r[j] = cfa_row(TL * ty + j);
		for (int tx = 0; tx < W / TL; tx++) {
			float m[3];
			tile_means(r, tx, m);
			int ok = 1;
			for (int c = 0; c < 3; c++)
				if (m[c] < 0.02f * clip[c] || m[c] > 0.6f * clip[c])
					ok = 0;
			if (!ok)
				continue;
			size_t b = (size_t)item * pbx + tx / PB;
			double *s = phase_sum + b * NP;
			for (int i = 0; i < NP; i++)
				s[i] += r[i / TL][TL * tx + i % TL];
			phase_n[b]++;
		}
	}
}

/* gains of tile (tx, ty): bilinear between the block centres */
static void phase_apply(int item, int thread)
{
	(void)thread;
	int ty = item;
	float fy = (ty + 0.5f) / PB - 0.5f;
	int by0 = (int)floorf(fy);
	float ay = fy - by0;
	int by1 = by0 + 1;

	by0 = by0 < 0 ? 0 : by0 >= pby ? pby - 1 : by0;
	by1 = by1 < 0 ? 0 : by1 >= pby ? pby - 1 : by1;
	float *r[TL];
	for (int j = 0; j < TL; j++)
		r[j] = cfa_row(TL * ty + j);
	for (int tx = 0; tx < W / TL; tx++) {
		float fx = (tx + 0.5f) / PB - 0.5f;
		int bx0 = (int)floorf(fx);
		float ax = fx - bx0;
		int bx1 = bx0 + 1;
		bx0 = bx0 < 0 ? 0 : bx0 >= pbx ? pbx - 1 : bx0;
		bx1 = bx1 < 0 ? 0 : bx1 >= pbx ? pbx - 1 : bx1;
		const float *g00 = phase_gain + ((size_t)by0 * pbx + bx0) * NP;
		const float *g01 = phase_gain + ((size_t)by0 * pbx + bx1) * NP;
		const float *g10 = phase_gain + ((size_t)by1 * pbx + bx0) * NP;
		const float *g11 = phase_gain + ((size_t)by1 * pbx + bx1) * NP;
		for (int i = 0; i < NP; i++) {
			float g = (1 - ay) * ((1 - ax) * g00[i] + ax * g01[i]) +
				  ay * ((1 - ax) * g10[i] + ax * g11[i]);
			r[i / TL][TL * tx + i % TL] *= g * pd_k[place_colour(i)];
		}
	}
}

/* the gains of one block from sums s over n tiles; 0 if not trusted */
static int block_gains(const double *s, long n, float *g)
{
	double col[3] = { 0 };
	int k[3] = { 0 };

	if (n < 50)
		return 0;
	for (int i = 0; i < NP; i++)
		if (!pd_place[i]) {
			col[place_colour(i)] += s[i];
			k[place_colour(i)]++;
		}
	for (int i = 0; i < NP; i++) {
		int c = place_colour(i);
		if (pd_place[i]) {
			g[i] = 1;
			continue;
		}
		double v = s[i] > 0 ? col[c] / k[c] / s[i] : 0;
		if (v < 0.8 || v > 1.25)
			return 0;
		g[i] = (float)v;
	}
	return 1;
}

static int phase_equalise(void)
{
	double all[NP] = { 0 };
	long nall = 0;
	float global[NP];

	if (W % TL || H % TL)
		return 0;
	pbx = (W / TL + PB - 1) / PB;
	pby = (H / TL + PB - 1) / PB;
	size_t nb = (size_t)pbx * pby;
	phase_sum = calloc(nb * NP, sizeof(double));
	phase_n = calloc(nb, sizeof(long));
	phase_gain = xalloc(nb * NP * sizeof(float));
	float *raw_gain = xalloc(nb * NP * sizeof(float));
	int *good = calloc(nb, sizeof(int));
	if (!phase_sum || !phase_n || !good)
		die("out of memory");
	run(phase_stats, pby);

	for (size_t b = 0; b < nb; b++) {
		nall += phase_n[b];
		for (int i = 0; i < NP; i++)
			all[i] += phase_sum[b * NP + i];
	}
	int ok = block_gains(all, nall, global);

	/*
	 * The viewfinder's colour: mean of a colour's places with the focus
	 * pixels over the mean without them (whole frame, middle range).
	 */
	if (nall && !hdr.pdaf_clean) {
		double sa[3] = { 0 }, sc[3] = { 0 };
		int ka[3] = { 0 }, kc[3] = { 0 };
		for (int i = 0; i < NP; i++) {
			int c = place_colour(i);
			sa[c] += all[i];
			ka[c]++;
			if (!pd_place[i]) {
				sc[c] += all[i];
				kc[c]++;
			}
		}
		for (int c = 0; c < 3; c++) {
			double k = sa[c] / ka[c] / (sc[c] / kc[c]);
			pd_k[c] = k > 0.8 && k < 1.25 ? (float)k : 1.0f;
		}
	}
	if (!ok)
		for (int i = 0; i < NP; i++)
			global[i] = 1;

	for (size_t b = 0; b < nb; b++)
		good[b] = ok && block_gains(phase_sum + b * NP, phase_n[b], raw_gain + b * NP);
	/* each block: the mean of its trusted 3x3 neighbourhood, else global */
	for (int by = 0; by < pby; by++)
		for (int bx = 0; bx < pbx; bx++) {
			float acc[NP] = { 0 };
			int k = 0;
			for (int j = by - 1; j <= by + 1; j++)
				for (int i = bx - 1; i <= bx + 1; i++) {
					if (j < 0 || i < 0 || j >= pby || i >= pbx ||
					    !good[(size_t)j * pbx + i])
						continue;
					for (int c = 0; c < NP; c++)
						acc[c] += raw_gain[((size_t)j * pbx + i) * NP + c];
					k++;
				}
			float *g = phase_gain + ((size_t)by * pbx + bx) * NP;
			for (int c = 0; c < NP; c++)
				g[c] = k ? acc[c] / k : global[c];
		}
	run(phase_apply, H / TL);
	for (int c = 0; c < 3; c++)
		clip[c] *= pd_k[c];
	if (opt.verbose > 1) {
		fprintf(stderr, "8x8 places, whole frame:");
		for (int i = 0; i < NP; i++)
			fprintf(stderr, "%s %.3f", i % TL ? "" : "\n ", global[i]);
		fputc('\n', stderr);
	}
	free(phase_sum);
	free(phase_n);
	free(phase_gain);
	free(raw_gain);
	free(good);
	return ok;
}

/*
 * A focus pixel from its row and column: green there from the two green
 * neighbours on each axis, plus the colour difference of the two
 * same-colour pixels on that axis; the axes weighted by their gradients.
 */
static void pdaf_fill(int item, int thread)
{
	(void)thread;
	for (int y = item * TL; y < item * TL + TL && y < H; y++) {
		float *r = cfa_row(y);
		const float *u = cfa_row(y - 1), *d = cfa_row(y + 1);
		const float *u2 = cfa_row(y - 2), *d2 = cfa_row(y + 2);
		const float *u3 = cfa_row(y - 3), *d3 = cfa_row(y + 3);
		const float *u1 = u, *d1 = d;

		for (int x = 0; x < W; x++) {
			if (!pd_place[(y % TL) * TL + x % TL])
				continue;
			float gh = 0.5f * (r[x - 1] + r[x + 1]);
			float gv = 0.5f * (u[x] + d[x]);
			float dh = 0.5f * ((r[x - 2] - 0.5f * (r[x - 3] + r[x - 1])) +
					   (r[x + 2] - 0.5f * (r[x + 1] + r[x + 3])));
			float dv = 0.5f * ((u2[x] - 0.5f * (u3[x] + u1[x])) +
					   (d2[x] - 0.5f * (d1[x] + d3[x])));
			float grh = fabsf(r[x - 2] - r[x + 2]) + fabsf(r[x - 1] - r[x + 1]);
			float grv = fabsf(u2[x] - d2[x]) + fabsf(u[x] - d[x]);
			float eps = 4 * noise_var(0.5f * (gh + gv)) + 1e-8f;
			float wh = 1.0f / (eps + grh * grh), wv = 1.0f / (eps + grv * grv);
			float v = (wh * (gh + dh) + wv * (gv + dv)) / (wh + wv);
			r[x] = v > 0 ? v : 0;
		}
	}
}

/* the border, mirrored about the edge pixels (keeps the pattern) */
static void pad_rows(void)
{
	for (int y = 0; y < H; y++) {
		float *d = cfa_row(y);
		for (int i = 1; i <= PAD; i++) {
			d[-i] = d[i];
			d[W - 1 + i] = d[W - 1 - i];
		}
	}
	for (int i = 1; i <= PAD; i++) {
		memcpy(cfa_row(-i) - PAD, cfa_row(i) - PAD, PW * sizeof(float));
		memcpy(cfa_row(H - 1 + i) - PAD, cfa_row(H - 1 - i) - PAD, PW * sizeof(float));
	}
}

/* ---- 2. noise model ---- */

#define NBINS 24
#define NSAMP 8192

static float noise_samples[NBINS][NSAMP];

static void estimate_noise(void)
{
	/*
	 * Green pixels: d = g - (left + right) / 2 of the same colour two
	 * pixels away; var(d) = 1.5 sigma^2 on flat ground. Median of |d|
	 * per brightness bin (texture raises the mean, much less the median),
	 * then a weighted line sigma^2 = a x + b.
	 */
	int count[NBINS] = { 0 };

	for (int y = 8; y < H - 8; y += 7) {
		const float *r = cfa_row(y);
		int x0 = pattern[y & 1][0] == 1 ? 0 : 1;

		for (int x = x0 + 8; x < W - 8; x += 22) {
			float m = (r[x - 2] + r[x] + r[x + 2]) / 3;
			float d = r[x] - 0.5f * (r[x - 2] + r[x + 2]);
			if (m <= 0 || m >= 0.9f * clip[1])
				continue;
			int b = (int)(sqrtf(m / clip[1]) * NBINS);
			if (b >= NBINS)
				b = NBINS - 1;
			if (count[b] < NSAMP)
				noise_samples[b][count[b]++] = fabsf(d);
		}
	}

	double sw = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
	int used = 0;

	for (int b = 0; b < NBINS; b++) {
		if (count[b] < 200)
			continue;
		qsort(noise_samples[b], count[b], sizeof(float), cmpf);
		float med = noise_samples[b][count[b] / 2];
		float sigma = med / 0.6745f / sqrtf(1.5f);
		float x = (b + 0.5f) / NBINS;
		x = x * x * clip[1];
		double w = count[b];
		sw += w;
		sx += w * x;
		sy += w * sigma * sigma;
		sxx += w * x * x;
		sxy += w * x * sigma * sigma;
		used++;
		if (opt.verbose > 1)
			fprintf(stderr, "noise bin %2d x %.4f n %5d sigma %.5f\n",
				b, x, count[b], sigma);
	}

	if (used >= 2 && sxx * sw - sx * sx > 0) {
		noise_a = (float)((sw * sxy - sx * sy) / (sw * sxx - sx * sx));
		noise_b = (float)((sy - noise_a * sx) / sw);
	} else if (used) {
		noise_a = 0;
		noise_b = (float)(sy / sw);
	} else {
		noise_a = 1e-4f;
		noise_b = 1e-6f;
	}
	if (noise_a < 0)
		noise_a = 0;
	if (noise_b < 1e-7f)
		noise_b = 1e-7f;
}

/* ---- 4a. quarter size chroma ---- */

static void quarter_rows(int item, int thread)
{
	(void)thread;
	int j = item;

	for (int i = 0; i < QW; i++) {
		float s[3] = { 0, 0, 0 };

		for (int dy = 0; dy < 4; dy++) {
			const float *r = cfa_row(4 * j + dy) + 4 * i;
			for (int dx = 0; dx < 4; dx++)
				s[pattern[dy & 1][dx & 1]] += r[dx];
		}
		float R = s[0] / 4, G = s[1] / 8, B = s[2] / 4;
		size_t k = (size_t)j * QW + i;
		qy[k] = 0.25f * (R + 2 * G + B);
		qc1[k] = R - G;
		qc2[k] = B - G;
	}
}

/*
 * Box mean of radius r over a w x h plane (edges: the window shrinks).
 * tmp: w x h; acc: w doubles.
 */
static void box_mean(const float *src, float *dst, float *tmp, double *acc,
		     int w, int h, int r)
{
	for (int y = 0; y < h; y++) {
		const float *s = src + (size_t)y * w;
		float *t = tmp + (size_t)y * w;
		double a = 0;
		int lo = 0, hi = -1;

		for (int x = 0; x < w; x++) {
			int nlo = x - r < 0 ? 0 : x - r, nhi = x + r >= w ? w - 1 : x + r;
			while (hi < nhi)
				a += s[++hi];
			while (lo < nlo)
				a -= s[lo++];
			t[x] = (float)(a / (hi - lo + 1));
		}
	}

	int lo = 0, hi = -1;

	memset(acc, 0, w * sizeof(double));
	for (int y = 0; y < h; y++) {
		int nlo = y - r < 0 ? 0 : y - r, nhi = y + r >= h ? h - 1 : y + r;
		while (hi < nhi) {
			const float *t = tmp + (size_t)(++hi) * w;
			for (int x = 0; x < w; x++)
				acc[x] += t[x];
		}
		while (lo < nlo) {
			const float *t = tmp + (size_t)(lo++) * w;
			for (int x = 0; x < w; x++)
				acc[x] -= t[x];
		}
		float inv = 1.0f / (hi - lo + 1);
		float *d = dst + (size_t)y * w;
		for (int x = 0; x < w; x++)
			d[x] = (float)acc[x] * inv;
	}
}

/*
 * Guided filter (He, Sun, Tang): q = mean(a) I + mean(b), a = cov(I, p) /
 * (var(I) + eps), b = mean(p) - a mean(I). eps per pixel: eps_k times
 * the noise model at the local brightness. Self-guided when p == I.
 * t: 5 planes of w x h; acc: w doubles. q may be one of I, p only if
 * it is not also in t.
 */
static void guided(const float *I, const float *p, float *q, int w, int h, int r,
		   float eps_k, float *t[5], double *acc)
{
	size_t n = (size_t)w * h;
	float *mI = t[0], *mp = t[1], *a = t[2], *b = t[3], *tmp = t[4];

	/* q doubles as a scratch plane until the end */
	box_mean(I, mI, tmp, acc, w, h, r);
	box_mean(p, mp, tmp, acc, w, h, r);
	for (size_t k = 0; k < n; k++)
		q[k] = I[k] * p[k];
	box_mean(q, a, tmp, acc, w, h, r);		/* mean(I p) */
	for (size_t k = 0; k < n; k++)
		q[k] = I[k] * I[k];
	box_mean(q, b, tmp, acc, w, h, r);		/* mean(I I) */
	for (size_t k = 0; k < n; k++) {
		float var = b[k] - mI[k] * mI[k];
		float cov = a[k] - mI[k] * mp[k];
		float eps = eps_k * noise_var(mI[k]);
		float ak = cov / ((var > 0 ? var : 0) + eps);
		a[k] = ak;
		b[k] = mp[k] - ak * mI[k];
	}
	box_mean(a, mI, tmp, acc, w, h, r);
	box_mean(b, mp, tmp, acc, w, h, r);
	for (size_t k = 0; k < n; k++)
		q[k] = mI[k] * I[k] + mp[k];
}

/*
 * Quarter-size chroma: a joint bilateral filter, 9 x 9 (36 x 36 pixels of
 * the photo), weights by distance and by how far a neighbour is in both
 * colour differences and in luma, measured in units of their noise. A
 * guided filter on the luma alone was tried first: where two colours meet
 * at about the same luma it bled one into the other, 16 pixels wide.
 * Noise of a colour difference here (4 red or blue pixels and 8 greens
 * averaged): about (gain / 4 + 1 / 8) sigma^2; of the luma: sigma^2 / 10.
 */
static float chroma_kc;

static void chroma_rows(int item, int thread)
{
	(void)thread;
	int y = item;
	float gmax = fmaxf(hdr.gains[0], hdr.gains[2]) / hdr.gains[1];
	float fc = chroma_kc * chroma_kc * (0.25f * gmax + 0.125f);
	float fy = chroma_kc * chroma_kc / 10.0f;
	float ws[9][9];

	for (int j = -4; j <= 4; j++)
		for (int i = -4; i <= 4; i++)
			ws[j + 4][i + 4] = expf(-(i * i + j * j) / (2.0f * 2.5f * 2.5f));

	for (int x = 0; x < QW; x++) {
		size_t k = (size_t)y * QW + x;
		float y0 = qy[k], c10 = qc1[k], c20 = qc2[k];
		float v = noise_var(y0);
		float ic = -0.5f / (fc * v), iy = -0.5f / (fy * v);
		float sw = 0, s1 = 0, s2 = 0;

		for (int j = -4; j <= 4; j++) {
			int yy = y + j;
			if (yy < 0 || yy >= QH)
				continue;
			const float *ly = qy + (size_t)yy * QW;
			const float *l1 = qc1 + (size_t)yy * QW, *l2 = qc2 + (size_t)yy * QW;
			for (int i = -4; i <= 4; i++) {
				int xx = x + i;
				if (xx < 0 || xx >= QW)
					continue;
				float d1 = l1[xx] - c10, d2 = l2[xx] - c20, dy = ly[xx] - y0;
				float w = ws[j + 4][i + 4] *
					  expf((d1 * d1 + d2 * d2) * ic + dy * dy * iy);
				sw += w;
				s1 += w * l1[xx];
				s2 += w * l2[xx];
			}
		}
		qd1[k] = s1 / sw;
		qd2[k] = s2 / sw;
	}
}

static void chroma_quarter(void)
{
	size_t n = (size_t)QW * QH;

	if (opt.no_denoise) {
		memcpy(qd1, qc1, n * sizeof(float));
		memcpy(qd2, qc2, n * sizeof(float));
		return;
	}
	/* a neighbour 2 sigma away in colour weighs exp(-2) of an equal one */
	chroma_kc = 2.0f * opt.chroma_nr;
	run(chroma_rows, QH);
}

/* ---- 3. demosaic ---- */

/* green for row y, x in [-1, W]; g points at x = 0 */
static void green_row(int y, float *g)
{
	const float *r = cfa_row(y);
	const float *u = cfa_row(y - 1), *d = cfa_row(y + 1);
	const float *u2 = cfa_row(y - 2), *d2 = cfa_row(y + 2);
	int gpar = pattern[y & 1][0] == 1 ? 0 : 1;	/* x parity of green in this row */

	for (int x = -1; x <= W; x++) {
		if (((x & 1) ^ gpar) == 0) {
			g[x] = r[x];
			continue;
		}
		if (opt.bilinear) {
			g[x] = 0.25f * (r[x - 1] + r[x + 1] + u[x] + d[x]);
			continue;
		}
		float c = r[x];
		float lh = 2 * c - r[x - 2] - r[x + 2];
		float lv = 2 * c - u2[x] - d2[x];
		float gh = 0.5f * (r[x - 1] + r[x + 1]) + 0.25f * lh;
		float gv = 0.5f * (u[x] + d[x]) + 0.25f * lv;
		float dh = fabsf(r[x - 1] - r[x + 1]) + fabsf(lh) +
			   0.5f * (fabsf(u[x - 1] - u[x + 1]) + fabsf(d[x - 1] - d[x + 1]));
		float dv = fabsf(u[x] - d[x]) + fabsf(lv) +
			   0.5f * (fabsf(u[x - 1] - d[x - 1]) + fabsf(u[x + 1] - d[x + 1]));
		float eps = 4 * noise_var(c);
		float wh = 1.0f / (eps + dh * dh), wv = 1.0f / (eps + dv * dv);
		/*
		 * No clamp to the neighbours here: on noise, a clamp cuts the
		 * Laplacian unevenly between the places of the 4x4 tile and
		 * leaves a 4-pixel dot pattern (measured: 3 levels of 255).
		 */
		g[x] = (wh * gh + wv * gv) / (wh + wv);
	}
}

/*
 * Red and blue for row y; green rows gu, g, gd (x from -1 to W).
 * Writes R and B at x in [0, W).
 */
static void rb_row(int y, const float *gu, const float *g, const float *gd, float *R, float *B)
{
	const float *r = cfa_row(y), *u = cfa_row(y - 1), *d = cfa_row(y + 1);

	for (int x = 0; x < W; x++) {
		int col = pattern[y & 1][x & 1];

		if (col == 1) {
			/* horizontal neighbours: the colour of the row's other pixel */
			int ch = pattern[y & 1][(x + 1) & 1];
			float hd = 0.5f * ((r[x - 1] - g[x - 1]) + (r[x + 1] - g[x + 1]));
			float vd = 0.5f * ((u[x] - gu[x]) + (d[x] - gd[x]));
			if (ch == 0) {
				R[x] = g[x] + hd;
				B[x] = g[x] + vd;
			} else {
				B[x] = g[x] + hd;
				R[x] = g[x] + vd;
			}
		} else {
			/* the other colour on the diagonals */
			float d1a = u[x - 1] - gu[x - 1], d1b = d[x + 1] - gd[x + 1];
			float d2a = u[x + 1] - gu[x + 1], d2b = d[x - 1] - gd[x - 1];
			float o;
			if (opt.bilinear) {
				o = 0.25f * (d1a + d1b + d2a + d2b);
			} else {
				float gr1 = fabsf(u[x - 1] - d[x + 1]) +
					    fabsf(2 * g[x] - gu[x - 1] - gd[x + 1]);
				float gr2 = fabsf(u[x + 1] - d[x - 1]) +
					    fabsf(2 * g[x] - gu[x + 1] - gd[x - 1]);
				float eps = 4 * noise_var(g[x]);
				float w1 = 1.0f / (eps + gr1 * gr1), w2 = 1.0f / (eps + gr2 * gr2);
				o = (w1 * 0.5f * (d1a + d1b) + w2 * 0.5f * (d2a + d2b)) / (w1 + w2);
			}
			if (col == 0) {
				R[x] = r[x];
				B[x] = g[x] + o;
			} else {
				B[x] = r[x];
				R[x] = g[x] + o;
			}
		}
	}
}

/* ---- tone ---- */

static void make_tone(void)
{
	for (int i = 0; i <= TONE_N + 1; i++) {
		double x = (double)i / TONE_N;
		if (x > 1)
			x = 1;
		/* the viewfinder's S-curve and gamma (DebayerCpu::updateGammaTable) */
		if (x < 0.5)
			x = 0.5 * pow(x / 0.5, hdr.contrast);
		else
			x = 1.0 - 0.5 * pow((1.0 - x) / 0.5, hdr.contrast);
		tone[i] = (float)pow(x, hdr.gamma);
	}
	for (int i = 0; i <= TONE_N; i++)
		tone_slope[i] = (tone[i + 1] - tone[i]) * TONE_N;
	tone_slope[TONE_N + 1] = tone_slope[TONE_N];
}

static inline float tone_at(float x)
{
	if (x <= 0)
		return tone[0];
	if (x >= 1)
		return tone[TONE_N];
	float f = x * TONE_N;
	int i = (int)f;
	return tone[i] + (f - i) * (tone[i + 1] - tone[i]);
}

static inline float slope_at(float x)
{
	return tone_slope[(int)(clampf(x, 0, 1) * TONE_N)];
}

/* ---- the output position of sensor pixel (x, y) ---- */

static inline uint8_t *out_px(int x, int y)
{
	int ox, oy;

	switch (hdr.orientation) {
	case 2: ox = W - 1 - x; oy = y; break;
	case 3: ox = W - 1 - x; oy = H - 1 - y; break;
	case 4: ox = x; oy = H - 1 - y; break;
	case 5: ox = y; oy = x; break;
	case 6: ox = H - 1 - y; oy = x; break;
	case 7: ox = H - 1 - y; oy = W - 1 - x; break;
	case 8: ox = y; oy = W - 1 - x; break;
	default: ox = x; oy = y; break;
	}
	return out + ((size_t)oy * OW + ox) * 3;
}

/* ---- 3-8. a stripe of rows ---- */

#define NPLANES 12

struct scratch {
	float *g;		/* (rows + 2) x (W + 2) */
	float *p[NPLANES];	/* rows x W */
	double *acc;		/* W */
};

static struct scratch *scratch;

static void stripe(int item, int thread)
{
	struct scratch *s = &scratch[thread];
	int y0 = item * STRIPE, y1 = y0 + STRIPE < H ? y0 + STRIPE : H;
	int ya = y0 - MARGIN < 0 ? 0 : y0 - MARGIN;
	int yb = y1 + MARGIN > H ? H : y1 + MARGIN;
	int n = yb - ya;
	size_t np = (size_t)n * W;
	int gw = W + 2;
	float *R = s->p[0], *G = s->p[1], *B = s->p[2];
	float *Y = s->p[3], *C1 = s->p[4], *C2 = s->p[5];
	float *Yd = s->p[6], *TH = s->p[7];
	float *t[5] = { s->p[8], s->p[9], s->p[10], s->p[11], R };

	/* green with one more row each side (rows ya-1 .. yb); cfa is padded */
	for (int y = ya - 1; y <= yb; y++)
		green_row(y, s->g + (size_t)(y - ya + 1) * gw + 1);

	for (int y = ya; y < yb; y++) {
		const float *gu = s->g + (size_t)(y - ya) * gw + 1;
		const float *g = gu + gw, *gd = g + gw;
		size_t o = (size_t)(y - ya) * W;
		rb_row(y, gu, g, gd, R + o, B + o);
		memcpy(G + o, g, W * sizeof(float));
	}

	/*
	 * Luma and chroma. Quarter pixel i covers full x 4i..4i+3: its
	 * centre is at 4i + 1.5.
	 */
	for (int y = ya; y < yb; y++) {
		size_t o = (size_t)(y - ya) * W;
		float fy = (y - 1.5f) * 0.25f;
		int qy0 = (int)floorf(fy);
		float ay = fy - qy0;
		int qy1 = qy0 + 1;
		qy0 = qy0 < 0 ? 0 : qy0 >= QH ? QH - 1 : qy0;
		qy1 = qy1 < 0 ? 0 : qy1 >= QH ? QH - 1 : qy1;
		const float *l1a = qc1 + (size_t)qy0 * QW, *l1b = qc1 + (size_t)qy1 * QW;
		const float *l2a = qc2 + (size_t)qy0 * QW, *l2b = qc2 + (size_t)qy1 * QW;
		const float *d1a = qd1 + (size_t)qy0 * QW, *d1b = qd1 + (size_t)qy1 * QW;
		const float *d2a = qd2 + (size_t)qy0 * QW, *d2b = qd2 + (size_t)qy1 * QW;

		for (int x = 0; x < W; x++) {
			float r = R[o + x], g = G[o + x], b = B[o + x];
			float yy = 0.25f * (r + 2 * g + b);
			float c1 = r - g, c2 = b - g;

			Y[o + x] = yy;
			if (!opt.no_denoise) {
				float fx = (x - 1.5f) * 0.25f;
				int qx0 = (int)floorf(fx);
				float ax = fx - qx0;
				int qx1 = qx0 + 1;
				qx0 = qx0 < 0 ? 0 : qx0 >= QW ? QW - 1 : qx0;
				qx1 = qx1 < 0 ? 0 : qx1 >= QW ? QW - 1 : qx1;
#define BL(pa, pb) ((1 - ay) * ((1 - ax) * pa[qx0] + ax * pa[qx1]) + \
		    ay * ((1 - ax) * pb[qx0] + ax * pb[qx1]))
				float l1 = BL(l1a, l1b), l2 = BL(l2a, l2b);
				float e1 = BL(d1a, d1b), e2 = BL(d2a, d2b);
#undef BL
				/* chroma detail above ~2 sigma of a colour difference */
				float th = 2.0f * opt.chroma_nr * sqrtf(2.0f * noise_var(yy));
				float h1 = c1 - l1, h2 = c2 - l2;
				h1 = h1 > th ? h1 - th : h1 < -th ? h1 + th : 0;
				h2 = h2 > th ? h2 - th : h2 < -th ? h2 + th : 0;
				c1 = e1 + h1;
				c2 = e2 + h2;
			}
			C1[o + x] = c1;
			C2[o + x] = c2;
		}
	}

	/* luma: a light self-guided filter, radius 2 (R is free from here) */
	if (opt.no_denoise || opt.luma_nr <= 0) {
		memcpy(Yd, Y, np * sizeof(float));
	} else {
		/* demosaiced luma noise is about 0.6 sigma: eps = (0.6 sigma k)^2 */
		float k = 0.36f * opt.luma_nr * opt.luma_nr;
		guided(Y, Y, Yd, W, n, 2, k, t, s->acc);
	}

	/* back to RGB, matrix, highlights, tone: into R G B (gamma domain) */
	for (size_t k = 0; k < np; k++) {
		float yy = Yd[k], c1 = C1[k], c2 = C2[k];
		float g = yy - 0.25f * (c1 + c2);
		float r = g + c1, b = g + c2;
		/* how close the sensor was to its clip here */
		float m = fmaxf(fmaxf(r / clip[0], g / clip[1]), b / clip[2]);

		if (use_matrix) {
			float rr = matrix[0] * r + matrix[1] * g + matrix[2] * b;
			float gg = matrix[3] * r + matrix[4] * g + matrix[5] * b;
			float bb = matrix[6] * r + matrix[7] * g + matrix[8] * b;
			r = rr;
			g = gg;
			b = bb;
		}
		if (m > 0.85f) {
			float t2 = clampf((m - 0.85f) / 0.15f, 0, 1);
			float w = fminf(fmaxf(fmaxf(r, g), b), 1.0f);
			r += t2 * (w - r);
			g += t2 * (w - g);
			b += t2 * (w - b);
		}
		R[k] = tone_at(r);
		G[k] = tone_at(g);
		B[k] = tone_at(b);
		/* the sharpening threshold: ~1.2 sigma of the luma, in the gamma domain */
		TH[k] = 1.2f * sqrtf(noise_var(yy)) * slope_at(yy);
	}

	/* sharpening: unsharp mask of the gamma luma, Gaussian sigma 1 */
	float *L = C1, *T = C2, *Bl = Yd;
	static const float gk[7] = { 0.00443f, 0.05399f, 0.24197f, 0.39894f,
				     0.24197f, 0.05399f, 0.00443f };

	if (!opt.no_sharpen) {
		for (size_t k = 0; k < np; k++)
			L[k] = 0.25f * (R[k] + 2 * G[k] + B[k]);
		for (int r = 0; r < n; r++) {
			const float *l = L + (size_t)r * W;
			float *t2 = T + (size_t)r * W;
			for (int x = 0; x < 3; x++) {
				float a = 0;
				for (int i = -3; i <= 3; i++)
					a += gk[i + 3] * l[abs(x + i)];
				t2[x] = a;
			}
			for (int x = 3; x < W - 3; x++)
				t2[x] = gk[3] * l[x] + gk[2] * (l[x - 1] + l[x + 1]) +
					gk[1] * (l[x - 2] + l[x + 2]) + gk[0] * (l[x - 3] + l[x + 3]);
			for (int x = W - 3; x < W; x++) {
				float a = 0;
				for (int i = -3; i <= 3; i++) {
					int xx = x + i >= W ? 2 * (W - 1) - (x + i) : x + i;
					a += gk[i + 3] * l[xx];
				}
				t2[x] = a;
			}
		}
		for (int r = 0; r < n; r++) {
			float *bl = Bl + (size_t)r * W;
			memset(bl, 0, W * sizeof(float));
			for (int i = -3; i <= 3; i++) {
				int rr = r + i < 0 ? -(r + i) : r + i >= n ? 2 * (n - 1) - (r + i) : r + i;
				const float *t2 = T + (size_t)rr * W;
				float w = gk[i + 3];
				for (int x = 0; x < W; x++)
					bl[x] += w * t2[x];
			}
		}
	}

	for (int y = y0; y < y1; y++) {
		size_t o = (size_t)(y - ya) * W;
		for (int x = 0; x < W; x++) {
			size_t k = o + x;
			float d = 0;
			if (!opt.no_sharpen) {
				float th = TH[k];
				d = L[k] - Bl[k];
				d = d > th ? d - th : d < -th ? d + th : 0;
				d = clampf(opt.sharpen * d, -0.08f, 0.08f);
			}
			uint8_t *p = out_px(x, y);
			p[0] = (uint8_t)(clampf(R[k] + d, 0, 1) * 255.0f + 0.5f);
			p[1] = (uint8_t)(clampf(G[k] + d, 0, 1) * 255.0f + 0.5f);
			p[2] = (uint8_t)(clampf(B[k] + d, 0, 1) * 255.0f + 0.5f);
		}
	}
}

/* ---- EXIF ---- */

static void put16(uint8_t *p, unsigned v)
{
	p[0] = v;
	p[1] = v >> 8;
}

static void put32(uint8_t *p, unsigned v)
{
	put16(p, v);
	put16(p + 2, v >> 16);
}

/* one IFD entry; data longer than 4 bytes goes to tiff + *data */
static void ifd_entry(uint8_t *tiff, uint8_t *e, unsigned tag, unsigned type,
		      unsigned count, const void *val, int *data)
{
	static const int size[] = { 0, 1, 1, 2, 4, 8, 1, 1 };
	int len = size[type] * count;

	put16(e, tag);
	put16(e + 2, type);
	put32(e + 4, count);
	memset(e + 8, 0, 4);
	if (len <= 4) {
		if (type == 3)
			put16(e + 8, *(const unsigned *)val);
		else if (type == 4)
			put32(e + 8, *(const unsigned *)val);
		else
			memcpy(e + 8, val, len);
	} else {
		put32(e + 8, *data);
		memcpy(tiff + *data, val, len);
		*data += (len + 1) & ~1;
	}
}

/* APP1 "Exif": Make, Model, Orientation 1, Software, dates, the size */
static int make_exif(uint8_t *app1, time_t when)
{
	char make[64] = "", model[64] = "", date[20];
	struct tm tm;
	FILE *f = fopen("/sys/firmware/devicetree/base/model", "r");

	/* "Samsung Galaxy A13 ...": the maker the first word, the rest the model */
	if (f) {
		char line[128] = "";
		if (fgets(line, sizeof(line), f)) {
			line[strcspn(line, "\n")] = 0;
			char *sp = strchr(line, ' ');
			if (sp) {
				*sp = 0;
				snprintf(make, sizeof(make), "%s", line);
				snprintf(model, sizeof(model), "%s", sp + 1);
			}
		}
		fclose(f);
	}
	localtime_r(&when, &tm);
	strftime(date, sizeof(date), "%Y:%m:%d %H:%M:%S", &tm);

	uint8_t *t = app1 + 6;
	int n0 = (make[0] ? 2 : 0) + 4;
	int ifd0 = 8, exif = ifd0 + 2 + 12 * n0 + 4;
	int n1 = 4;
	int data = exif + 2 + 12 * n1 + 4;
	unsigned one = 1, w = OW, h = OH, ex = exif;
	uint8_t *e = t + ifd0 + 2;

	memcpy(app1, "Exif\0\0", 6);
	memcpy(t, "II*\0", 4);
	put32(t + 4, 8);
	put16(t + ifd0, n0);
	if (make[0]) {
		ifd_entry(t, e, 0x010f, 2, strlen(make) + 1, make, &data);
		e += 12;
		ifd_entry(t, e, 0x0110, 2, strlen(model) + 1, model, &data);
		e += 12;
	}
	ifd_entry(t, e, 0x0112, 3, 1, &one, &data);
	e += 12;
	ifd_entry(t, e, 0x0131, 2, 10, "a13-still", &data);
	e += 12;
	ifd_entry(t, e, 0x0132, 2, 20, date, &data);
	e += 12;
	ifd_entry(t, e, 0x8769, 4, 1, &ex, &data);
	e += 12;
	put32(e, 0);

	e = t + exif + 2;
	put16(t + exif, n1);
	ifd_entry(t, e, 0x9000, 7, 4, "0232", &data);
	e += 12;
	ifd_entry(t, e, 0x9003, 2, 20, date, &data);
	e += 12;
	ifd_entry(t, e, 0xa002, 4, 1, &w, &data);
	e += 12;
	ifd_entry(t, e, 0xa003, 4, 1, &h, &data);
	e += 12;
	put32(e, 0);
	return 6 + data;
}

/* ---- JPEG ---- */

static void write_jpeg(const char *path, time_t when)
{
	char dir[4096], *slash, tmp[4200];
	struct jpeg_compress_struct ci;
	struct jpeg_error_mgr jerr;
	uint8_t app1[1024] = { 0 };
	int app1_len = make_exif(app1, when);

	snprintf(dir, sizeof(dir), "%s", path);
	slash = strrchr(dir, '/');
	if (slash)
		slash[1] = 0;
	else
		dir[0] = 0;
	snprintf(tmp, sizeof(tmp), "%s.a13-still-XXXXXX", dir);

	int fd = mkostemp(tmp, O_CLOEXEC);
	if (fd < 0)
		die("%s: %s", tmp, strerror(errno));
	FILE *f = fdopen(fd, "wb");
	if (!f)
		die("fdopen: %s", strerror(errno));

	ci.err = jpeg_std_error(&jerr);
	jpeg_create_compress(&ci);
	jpeg_stdio_dest(&ci, f);
	ci.image_width = OW;
	ci.image_height = OH;
	ci.input_components = 3;
	ci.in_color_space = JCS_RGB;
	jpeg_set_defaults(&ci);
	jpeg_set_quality(&ci, opt.quality, TRUE);
	ci.write_JFIF_header = FALSE;	/* the EXIF APP1 first */
	ci.dct_method = JDCT_ISLOW;
	jpeg_start_compress(&ci, TRUE);
	jpeg_write_marker(&ci, JPEG_APP0 + 1, app1, app1_len);
	while (ci.next_scanline < ci.image_height) {
		JSAMPROW row = out + (size_t)ci.next_scanline * OW * 3;
		jpeg_write_scanlines(&ci, &row, 1);
	}
	jpeg_finish_compress(&ci);
	jpeg_destroy_compress(&ci);

	if (fflush(f) || fsync(fd) || fchmod(fd, 0644)) {
		int e = errno;
		fclose(f);
		unlink(tmp);
		die("%s: %s", tmp, strerror(e));
	}
	if (fclose(f)) {
		int e = errno;
		unlink(tmp);
		die("%s: %s", tmp, strerror(e));
	}
	if (rename(tmp, path)) {
		int e = errno;
		unlink(tmp);
		die("%s: %s", path, strerror(e));
	}
}

/* ---- main ---- */

static void usage(void)
{
	fputs("usage: a13-still [-q QUALITY] [-v] [--keep] IN.a13raw OUT.jpg\n"
	      "  -q N            JPEG quality (default 92)\n"
	      "  -v              timings and the noise model on stderr (-vv: more)\n"
	      "  --keep          keep the input (deleted by default)\n"
	      "  --sharpen A     unsharp mask amount (default 0.8)\n"
	      "  --luma-nr K     luma noise reduction strength (default 1, 0 = off)\n"
	      "  --chroma-nr K   chroma noise reduction strength (default 1)\n"
	      "  --no-denoise --no-sharpen --bilinear   for tests\n"
	      "  A13_STILL_THREADS=N  threads (default: the CPUs)\n", stderr);
	exit(2);
}

int main(int argc, char **argv)
{
	const char *in = NULL, *outpath = NULL;
	double t0 = now(), t;

	for (int i = 1; i < argc; i++) {
		const char *a = argv[i];
		if (!strcmp(a, "-q") && i + 1 < argc)
			opt.quality = atoi(argv[++i]);
		else if (!strcmp(a, "-v"))
			opt.verbose++;
		else if (!strcmp(a, "-vv"))
			opt.verbose += 2;
		else if (!strcmp(a, "--keep"))
			opt.keep = 1;
		else if (!strcmp(a, "--bilinear"))
			opt.bilinear = 1;
		else if (!strcmp(a, "--no-denoise"))
			opt.no_denoise = 1;
		else if (!strcmp(a, "--no-sharpen"))
			opt.no_sharpen = 1;
		else if (!strcmp(a, "--sharpen") && i + 1 < argc)
			opt.sharpen = strtof(argv[++i], NULL);
		else if (!strcmp(a, "--luma-nr") && i + 1 < argc)
			opt.luma_nr = strtof(argv[++i], NULL);
		else if (!strcmp(a, "--chroma-nr") && i + 1 < argc)
			opt.chroma_nr = strtof(argv[++i], NULL);
		else if (a[0] == '-' && a[1])
			usage();
		else if (!in)
			in = a;
		else if (!outpath)
			outpath = a;
		else
			usage();
	}
	if (!in || !outpath)
		usage();
	if (opt.quality < 1 || opt.quality > 100)
		opt.quality = 92;

	int fd = open(in, O_RDONLY | O_CLOEXEC);
	struct stat st;
	if (fd < 0 || fstat(fd, &st))
		die("%s: %s", in, strerror(errno));
	if (st.st_size < HEADER_SIZE)
		die("%s: too short", in);
	const uint8_t *file = mmap(NULL, st.st_size, PROT_READ, MAP_PRIVATE | MAP_POPULATE, fd, 0);
	if (file == MAP_FAILED)
		die("%s: %s", in, strerror(errno));
	close(fd);

	char text[HEADER_SIZE + 1];
	memcpy(text, file, HEADER_SIZE);
	text[HEADER_SIZE] = 0;
	parse_header(text, &hdr);
	W = hdr.width;
	H = hdr.height;
	raw = file + HEADER_SIZE;

	int packed = !strcmp(hdr.packing, "mtisp") || !strcmp(hdr.packing, "csi2");
	if (!packed && strcmp(hdr.packing, "none"))
		die("unknown packing %s", hdr.packing);
	if (packed && hdr.bits != 10)
		die("packed input must be 10-bit");
	if (hdr.stride < (packed ? W * 5 / 4 : W * 2) ||
	    (size_t)st.st_size < HEADER_SIZE + (size_t)hdr.stride * H)
		die("%s: stride %d or size %lld too small", in, hdr.stride, (long long)st.st_size);

	static const char *orders[] = { "RGGB", "GRBG", "GBRG", "BGGR" };
	static const int pats[4][4] = { { 0, 1, 1, 2 }, { 1, 0, 2, 1 },
					{ 1, 2, 0, 1 }, { 2, 1, 1, 0 } };
	int oi;
	for (oi = 0; oi < 4; oi++)
		if (!strcmp(hdr.order, orders[oi]))
			break;
	if (oi == 4)
		die("unsupported Bayer order %s", hdr.order);
	for (int i = 0; i < 4; i++)
		pattern[i / 2][i % 2] = pats[oi][i];

	/*
	 * The viewfinder: a value v in [0, 1] of full scale goes through its
	 * LUT as black[c] + gain[c] (v - black[c]), normalised by the green
	 * black: x = gain[c] (v - black[c]) / (1 - black[1]).
	 */
	float norm = 1.0f / (1.0f - hdr.black[1]);
	for (int c = 0; c < 3; c++) {
		lin_scale[c] = hdr.gains[c] * norm;
		lin_black[c] = hdr.gains[c] * hdr.black[c] * norm;
		clip[c] = hdr.gains[c] * (1.0f - hdr.black[c]) * norm;
	}
	/* the combined matrix includes the gains: take them out again */
	use_matrix = hdr.ccm_enabled;
	for (int i = 0; i < 9; i++)
		matrix[i] = use_matrix ? hdr.ccm[i] / hdr.gains[i % 3] : (i % 4 == 0);

	long ncpu = sysconf(_SC_NPROCESSORS_ONLN);
	nthreads = ncpu < 1 ? 1 : ncpu > 64 ? 64 : (int)ncpu;
	if (getenv("A13_STILL_THREADS"))
		nthreads = (int)clampf(atoi(getenv("A13_STILL_THREADS")), 1, 64);

	PW = W + 2 * PAD;
	cfa = xalloc((size_t)PW * (H + 2 * PAD) * sizeof(float));
	t = now();
	run(unpack_rows, (H + 15) / 16);
	pad_rows();
	pdaf_detect();
	int equalised = phase_equalise();
	pad_rows();
	double t_unpack = now() - t;

	t = now();
	estimate_noise();
	double t_noise = now() - t;

	t = now();
	run(pdaf_fill, (H + TL - 1) / TL);
	pad_rows();
	double t_pdaf = now() - t;

	t = now();
	QW = W / 4;
	QH = H / 4;
	size_t qn = (size_t)QW * QH;
	qy = xalloc(qn * sizeof(float));
	qc1 = xalloc(qn * sizeof(float));
	qc2 = xalloc(qn * sizeof(float));
	qd1 = xalloc(qn * sizeof(float));
	qd2 = xalloc(qn * sizeof(float));
	run(quarter_rows, QH);
	chroma_quarter();
	double t_quarter = now() - t;

	make_tone();
	OW = hdr.orientation >= 5 ? H : W;
	OH = hdr.orientation >= 5 ? W : H;
	out = xalloc((size_t)OW * OH * 3);

	t = now();
	int rows = STRIPE + 2 * MARGIN;
	scratch = calloc(nthreads, sizeof(*scratch));
	if (!scratch)
		die("out of memory");
	for (int i = 0; i < nthreads; i++) {
		scratch[i].g = xalloc((size_t)(rows + 2) * (W + 2) * sizeof(float));
		for (int j = 0; j < NPLANES; j++)
			scratch[i].p[j] = xalloc((size_t)rows * W * sizeof(float));
		scratch[i].acc = xalloc(W * sizeof(double));
	}
	run(stripe, (H + STRIPE - 1) / STRIPE);
	double t_stripes = now() - t;

	for (int i = 0; i < nthreads; i++) {
		free(scratch[i].g);
		for (int j = 0; j < NPLANES; j++)
			free(scratch[i].p[j]);
		free(scratch[i].acc);
	}
	free(scratch);
	free(cfa);

	t = now();
	write_jpeg(outpath, st.st_mtime);
	double t_jpeg = now() - t;

	munmap((void *)file, st.st_size);
	if (!opt.keep && unlink(in))
		fprintf(stderr, "a13-still: %s: %s\n", in, strerror(errno));

	if (opt.verbose) {
		struct rusage ru;
		getrusage(RUSAGE_SELF, &ru);
		fprintf(stderr, "a13-still: %dx%d %s %s orientation %d, %d threads\n",
			W, H, hdr.order, hdr.packing, hdr.orientation, nthreads);
		if (!equalised)
			fprintf(stderr, "8x8 places: not equalised\n");
		fprintf(stderr, "focus pixels: layout %s, colour kept as the viewfinder's: "
			"red x%.3f blue x%.3f; %.3f s\n", pd_found ? "found" : "default",
			pd_k[0], pd_k[2], t_pdaf);
		fprintf(stderr, "noise: sigma^2 = %.3g x + %.3g (sigma at 0.18: %.4f)\n",
			noise_a, noise_b, sqrtf(noise_var(0.18f)));
		fprintf(stderr, "time: unpack %.3f noise %.3f chroma %.3f stripes %.3f "
			"jpeg %.3f total %.3f s; max RSS %ld MB\n",
			t_unpack, t_noise, t_quarter, t_stripes, t_jpeg, now() - t0,
			ru.ru_maxrss / 1024);
	}
	return 0;
}

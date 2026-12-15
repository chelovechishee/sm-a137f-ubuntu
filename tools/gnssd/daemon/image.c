// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * a13-gnssd: the DSP image, read at run time from the phone's own /vendor
 * (SPEC 4). No image byte is ever in our repo.
 *
 * Checks, any mismatch refuses: the library's sha256, the region's sha256,
 * and the container's self-check 2*W + 8 == region length.
 * Settings (tests inject a synthetic library and its hashes):
 *   A13_GNSSD_LIB            /vendor/lib/libmnl.so
 *   A13_GNSSD_LIB_SHA256     the library's hash (SPEC 4.1)
 *   A13_GNSSD_REGION         OFFSET:LENGTH (0x1E4424:63906)
 *   A13_GNSSD_REGION_SHA256  the region's hash (SPEC 4.1)
 *
 * Clean-room: written from SPEC.md (v1) section 4 only.
 */
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "gnssd.h"

#define LIB_DEFAULT "/vendor/lib/libmnl.so"
#define LIB_SHA "75c087be1338a4b647d78e33e3ac6060ff7bed1c299f8038192e1b60159d156f"
#define REGION_DEFAULT "0x1E4424:63906"
#define REGION_SHA "32ade7e6d0e9edaaa29071bf6c1b42b4f4baadeeba8f1ba00d4ca02d393ef2fe"

int image_cfg_env(struct image_cfg *c, char *err, size_t errlen)
{
	const char *r = env_str("A13_GNSSD_REGION", REGION_DEFAULT);
	char *end;

	memset(c, 0, sizeof(*c));
	snprintf(c->lib, sizeof(c->lib), "%s", env_str("A13_GNSSD_LIB", LIB_DEFAULT));
	c->off = strtoull(r, &end, 0);
	if (*end != ':') {
		snprintf(err, errlen, "A13_GNSSD_REGION: OFFSET:LENGTH expected");
		return -1;
	}
	c->len = strtoul(end + 1, &end, 0);
	if (*end || c->len < IMG_HDR || c->len > (1u << 20)) {
		snprintf(err, errlen, "A13_GNSSD_REGION: bad length");
		return -1;
	}
	if (hex_decode(env_str("A13_GNSSD_LIB_SHA256", LIB_SHA), c->lib_sha, 32) ||
	    hex_decode(env_str("A13_GNSSD_REGION_SHA256", REGION_SHA), c->reg_sha, 32)) {
		snprintf(err, errlen, "a sha256 setting is not 64 hex digits");
		return -1;
	}
	return 0;
}

static uint16_t le16(const uint8_t *p) { return (uint16_t)(p[0] | p[1] << 8); }

/* The container header (SPEC 4.2); im takes buf. */
int image_parse(struct dsp_image *im, uint8_t *buf, size_t len, char *err, size_t errlen)
{
	if (len < IMG_HDR) {
		snprintf(err, errlen, "image shorter than its header");
		return -1;
	}
	im->words = le16(buf);
	im->load = le16(buf + 2);
	im->exec = le16(buf + 4);
	im->key = le16(buf + 6);
	if (2u * im->words + IMG_HDR != len) {
		snprintf(err, errlen, "refused: image self-check failed: 2*W+8 = %u, region %zu bytes",
			 2u * im->words + IMG_HDR, len);
		return -1;
	}
	im->buf = buf;
	im->len = len;
	return 0;
}

int image_load(const struct image_cfg *c, struct dsp_image *im, char *err, size_t errlen)
{
	uint8_t chunk[65536], h[32];
	struct sha256 s;
	uint8_t *reg = NULL;
	uint64_t pos = 0;
	int fd;

	memset(im, 0, sizeof(*im));
	fd = open(c->lib, O_RDONLY | O_CLOEXEC);
	if (fd < 0) {
		snprintf(err, errlen, "cannot open %s: %s", c->lib, strerror(errno));
		return -1;
	}
	reg = malloc(c->len);
	if (!reg) {
		close(fd);
		snprintf(err, errlen, "out of memory");
		return -1;
	}
	/* one pass: hash the whole library, copy the region out of it */
	sha256_init(&s);
	for (;;) {
		ssize_t k = read(fd, chunk, sizeof(chunk));
		uint64_t a, b;

		if (k < 0 && errno == EINTR)
			continue;
		if (k < 0) {
			snprintf(err, errlen, "read %s: %s", c->lib, strerror(errno));
			goto fail;
		}
		if (k == 0)
			break;
		sha256_update(&s, chunk, (size_t)k);
		a = pos > c->off ? pos : c->off;
		b = pos + (uint64_t)k < c->off + c->len ? pos + (uint64_t)k : c->off + c->len;
		if (a < b)
			memcpy(reg + (a - c->off), chunk + (a - pos), (size_t)(b - a));
		pos += (uint64_t)k;
	}
	close(fd);
	fd = -1;
	sha256_final(&s, h);
	if (memcmp(h, c->lib_sha, 32)) {
		char hx[65];

		hex_encode(h, 32, hx);
		snprintf(err, errlen, "refused: %s sha256 %s is not the library this host knows "
			 "(a new libmnl needs a new reader pass)", c->lib, hx);
		goto fail;
	}
	if (pos < c->off + c->len) {
		snprintf(err, errlen, "refused: %s ends before the image region", c->lib);
		goto fail;
	}
	sha256(reg, c->len, h);
	memcpy(im->sha, h, 32);
	if (memcmp(h, c->reg_sha, 32)) {
		snprintf(err, errlen, "refused: the image region's sha256 does not match");
		goto fail;
	}
	if (image_parse(im, reg, c->len, err, errlen))
		goto fail;
	return 0;
fail:
	if (fd >= 0)
		close(fd);
	free(reg);
	memset(im, 0, sizeof(*im));
	return -1;
}

void image_free(struct dsp_image *im)
{
	free(im->buf);
	memset(im, 0, sizeof(*im));
}

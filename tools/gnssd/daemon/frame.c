// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * a13-gnssd: the frame codec on the /dev/stpgps byte stream (SPEC 3).
 *
 *   AA F0 | LEN(2) ID(2) DATA(n) CHECKSUM(2) | AA 0F      (all LE)
 *   LEN low 12 bits = n + 4; ID = 0xFE00 | type; CHECKSUM = 16-bit sum of
 *   LEN, ID and DATA bytes before stuffing; between the markers 0xAA is sent
 *   as DE DF and 0xDE as DE E0.
 *
 * Clean-room: written from SPEC.md (v1) section 3 only.
 */
#include <string.h>

#include "gnssd.h"

uint16_t frame_checksum(const uint8_t *p, size_t n)
{
	uint16_t s = 0;

	while (n--)
		s = (uint16_t)(s + *p++);
	return s;
}

size_t stuffed_extra(const uint8_t *p, size_t n)
{
	size_t k = 0;

	while (n--) {
		if (*p == FR_SYNC_A || *p == FR_ESC)
			k++;
		p++;
	}
	return k;
}

static size_t put(uint8_t *out, size_t o, uint8_t b)
{
	if (b == FR_SYNC_A) {
		out[o++] = FR_ESC;
		out[o++] = FR_ESC_AA;
	} else if (b == FR_ESC) {
		out[o++] = FR_ESC;
		out[o++] = FR_ESC_DE;
	} else {
		out[o++] = b;
	}
	return o;
}

/* The stuffed frame in out; its length, or 0 if it does not fit. */
size_t frame_encode(uint8_t type, const uint8_t *data, size_t n, uint8_t *out, size_t cap)
{
	return frame_encode_hi(type, 0, data, n, out, cap);
}

/* len_hi: LEN's top 4 bits; the host sends 0, the fake DSP tests others */
size_t frame_encode_hi(uint8_t type, uint8_t len_hi, const uint8_t *data, size_t n, uint8_t *out,
		       size_t cap)
{
	uint8_t hdr[4];
	uint16_t sum;
	size_t o = 0, i;

	if (n > FR_MAX_DATA || cap < 4 + 2 * (n + 6))
		return 0;
	hdr[0] = (uint8_t)((n + 4) & 0xff);
	hdr[1] = (uint8_t)((((n + 4) >> 8) & 0x0f) | (len_hi & 15) << 4);
	hdr[2] = type;
	hdr[3] = FR_ID_HI;
	sum = (uint16_t)(frame_checksum(hdr, 4) + frame_checksum(data, n));
	out[o++] = FR_SYNC_A;
	out[o++] = FR_SYNC_B;
	for (i = 0; i < 4; i++)
		o = put(out, o, hdr[i]);
	for (i = 0; i < n; i++)
		o = put(out, o, data[i]);
	o = put(out, o, (uint8_t)(sum & 0xff));
	o = put(out, o, (uint8_t)(sum >> 8));
	out[o++] = FR_SYNC_A;
	out[o++] = FR_END_B;
	return o;
}

/* SPEC 3.3: rotate left by 5, then XOR 0x59; and the inverse (fake DSP). */
void dsp_deobfuscate(uint8_t *p, size_t n)
{
	for (; n; n--, p++)
		*p = (uint8_t)(((*p << 5) | (*p >> 3)) ^ 0x59);
}

void dsp_obfuscate(uint8_t *p, size_t n)
{
	for (; n; n--, p++) {
		uint8_t b = (uint8_t)(*p ^ 0x59);

		*p = (uint8_t)((b >> 5) | (b << 3));
	}
}

enum { HUNT, HUNT_AA, BODY, BODY_AA, BODY_DE };

void fdec_init(struct fdec *d)
{
	memset(d, 0, sizeof(*d));
	d->st = HUNT;
}

static void finish(struct fdec *d, frame_cb cb, void *ctx)
{
	const uint8_t *b = d->body;
	uint16_t len, id, sum;
	size_t n;

	if (d->n < 6) {
		d->s.bad_len++;
		return;
	}
	n = d->n - 6;
	len = (uint16_t)(b[0] | b[1] << 8);
	id = (uint16_t)(b[2] | b[3] << 8);
	sum = (uint16_t)(b[d->n - 2] | b[d->n - 1] << 8);
	if ((len & 0x0fff) != n + 4) {
		d->s.bad_len++;
		return;
	}
	if (frame_checksum(b, d->n - 2) != sum) {
		d->s.bad_sum++;
		return;
	}
	if ((id >> 8) != FR_ID_HI) {
		d->s.bad_id++;
		return;
	}
	d->s.frames++;
	d->f.type = (uint8_t)(id & 0xff);
	d->f.len_field = len;
	d->f.n = n;
	memcpy(d->f.data, b + 4, n);
	cb(ctx, &d->f);
}

static void body_byte(struct fdec *d, uint8_t c)
{
	if (d->n >= sizeof(d->body)) {
		d->s.overflow++;
		d->st = HUNT;
		return;
	}
	d->body[d->n++] = c;
}

/* Streaming: any chunking, junk between frames, partial frames. */
void fdec_feed(struct fdec *d, const uint8_t *p, size_t n, frame_cb cb, void *ctx)
{
	for (; n; n--) {
		uint8_t c = *p++;

		switch (d->st) {
		case HUNT:
			if (c == FR_SYNC_A)
				d->st = HUNT_AA;
			else
				d->s.junk++;
			break;
		case HUNT_AA:
			if (c == FR_SYNC_B) {
				d->st = BODY;
				d->n = 0;
			} else if (c != FR_SYNC_A) {
				d->st = HUNT;
				d->s.junk += 2;
			} else {
				d->s.junk++;
			}
			break;
		case BODY:
			if (c == FR_SYNC_A)
				d->st = BODY_AA;
			else if (c == FR_ESC)
				d->st = BODY_DE;
			else
				body_byte(d, c);
			break;
		case BODY_DE:
			if (c == FR_ESC_AA || c == FR_ESC_DE) {
				d->st = BODY;
				body_byte(d, c == FR_ESC_AA ? FR_SYNC_A : FR_ESC);
			} else {
				d->s.bad_esc++;
				d->st = c == FR_SYNC_A ? HUNT_AA : HUNT;
			}
			break;
		case BODY_AA:
			if (c == FR_END_B) {
				d->st = HUNT;
				finish(d, cb, ctx);
			} else if (c == FR_SYNC_B) {
				d->s.resync++;
				d->st = BODY;
				d->n = 0;
			} else {
				d->s.bad_esc++;
				d->st = c == FR_SYNC_A ? HUNT_AA : HUNT;
			}
			break;
		}
	}
}

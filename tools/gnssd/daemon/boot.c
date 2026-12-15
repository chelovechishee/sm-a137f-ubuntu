// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * a13-gnssd: booting the DSP after open() (SPEC 5), and the link state
 * that sorts the DSP's frames into boot acks and runtime messages.
 *
 *   boot-info  type 0x08, 106 bytes, counter 0      -> ack 0x31 echoing 0
 *   fragments  type 0x0C, u16 counter + code slot    -> ack 0x32 echoing it
 *   strictly stop-and-wait; each frame waits 200 ms * 2^retry, retry 0-4.
 *   Boot-info timeout: sync command (0x05, 0x0004) three times, a pause of
 *   500 ms * retry number, boot-info again. Fragment timeout: the same
 *   fragment again. 5 failed waits on one frame end the boot. After the
 *   last slot's ack the DSP runs the code by itself.
 *
 * Clean-room: written from SPEC.md (v1.1) sections 3.4, 5 and 6 and its
 * answers A2-A14 only.
 */
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "gnssd.h"

static uint16_t le16(const uint8_t *p) { return (uint16_t)(p[0] | p[1] << 8); }
static void put16(uint8_t *p, uint16_t v) { p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8); }

/* SPEC 5.3: 1400-byte chunks; a chunk that would pass 1413 bytes once
 * stuffed goes as two slots, 700 bytes and the rest. */
int boot_slots(const uint8_t *code, size_t n, struct slot *s, int max)
{
	size_t off = 0;
	int k = 0;

	while (off < n) {
		size_t len = n - off < FRAG_CHUNK ? n - off : FRAG_CHUNK;

		if (len + stuffed_extra(code + off, len) > FRAG_LIMIT) {
			if (k + 2 > max)
				return -1;
			s[k].off = (uint32_t)off;
			s[k++].len = FRAG_HALF;
			s[k].off = (uint32_t)(off + FRAG_HALF);
			s[k++].len = (uint16_t)(len - FRAG_HALF);
		} else {
			if (k + 1 > max)
				return -1;
			s[k].off = (uint32_t)off;
			s[k++].len = (uint16_t)len;
		}
		off += len;
	}
	return k;
}

/* The on-phone 106-byte template (SPEC 5.2): device data, never guessed. */
static int fail(char *err, size_t errlen, const char *path, const char *what)
{
	snprintf(err, errlen, "refused: %s %s", path, what);
	return -1;
}

/* The on-phone 106-byte template (SPEC 5.2, A13) and its side file
 * PATH.meta: "region_sha256 HEX" (the image region it was recorded with)
 * and "coclock N" (ioctl 11's answer then, A14). Device data, never guessed. */
int bootinfo_template_load(const char *path, uint8_t out[BOOTINFO_LEN], struct bootinfo_meta *m,
			   char *err, size_t errlen)
{
	char mp[600], line[200], hx[80];
	int have_sha = 0, have_cc = 0;
	struct stat st;
	uint8_t extra;
	FILE *f;
	ssize_t k;
	int fd;

	fd = open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
	if (fd < 0) {
		snprintf(err, errlen, "refused: no boot-info template %s (%s); it is recorded "
			 "on this phone, never guessed", path, strerror(errno));
		return -1;
	}
	if (fstat(fd, &st) || !S_ISREG(st.st_mode) || (st.st_mode & 022)) {
		close(fd);
		return fail(err, errlen, path, "is not a regular file writable only by its owner");
	}
	k = read(fd, out, BOOTINFO_LEN);
	if (k != BOOTINFO_LEN || read(fd, &extra, 1) != 0) {
		close(fd);
		return fail(err, errlen, path, "is not exactly 106 bytes");
	}
	close(fd);
	if (le16(out) != 0x001A || le16(out + 96) != 0x6768 || out[102] != 1 || out[103] != 0 ||
	    out[104] != 'N' || out[105] != 'O')
		return fail(err, errlen, path, "does not look like this phone's boot-info block "
			    "(0-1, 96-97, 102, 103 or 104-105)");
	snprintf(mp, sizeof(mp), "%s.meta", path);
	f = fopen(mp, "re");
	if (!f)
		return fail(err, errlen, mp, "is missing (the image hash and co-clock flag the "
			    "template was recorded with)");
	while (fgets(line, sizeof(line), f)) {
		if (sscanf(line, "region_sha256 %79s", hx) == 1 && !hex_decode(hx, m->region_sha, 32))
			have_sha = 1;
		else if (sscanf(line, "coclock %d", &m->coclock) == 1)
			have_cc = 1;
	}
	fclose(f);
	if (!have_sha || !have_cc)
		return fail(err, errlen, mp, "needs region_sha256 and coclock lines");
	return 0;
}

/* Only the fields SPEC 5.2 lets the host write; the rest stays as recorded. */
void bootinfo_build(const uint8_t tmpl[BOOTINFO_LEN], const struct dsp_image *im, int nslots,
		    uint8_t out[BOOTINFO_LEN])
{
	memcpy(out, tmpl, BOOTINFO_LEN);
	put16(out + 2, 0);
	memcpy(out + 14, im->buf, IMG_HDR);
	put16(out + 22, (uint16_t)(nslots - 1));
	put16(out + 96, 0x6768);
	out[102] = 1;
}

void link_init(struct link *l, struct trace *t, int deobfuscate)
{
	memset(l, 0, sizeof(*l));
	l->st = LINK_OFF;
	l->trace = t;
	l->deobfuscate = deobfuscate;
}

void link_on_frame(void *ctx, const struct frame *f)
{
	struct link *l = ctx;
	static struct frame rt;

	l->rx_types[f->type]++;
	l->rx_frames++;
	trace_frame(l->trace, 'R', f->type, (uint8_t)(f->len_field >> 12), f->data, f->n);
	if (f->type < 0x1D || f->type > 0x63) {
		l->ignored++;           /* SPEC 3.4: not a DSP-to-host type */
		return;
	}
	if (l->st == LINK_BOOT) {
		/* A4: 0x31 acks boot-info, 0x32 a fragment, each with its counter */
		if ((f->type == T_ACK_INFO || f->type == T_ACK_FRAG) && f->n >= 2) {
			uint16_t c = le16(f->data);

			if (f->type == T_ACK_INFO && !l->got_first_ack && f->n >= 4) {
				l->got_first_ack = 1;
				l->ack_word2 = le16(f->data + 2);
			}
			if (f->type == l->want_type && c == l->want)
				l->acked = 1;
			else
				dbg("boot: ack 0x%02x %u while waiting for 0x%02x %u", f->type, c,
				    l->want_type, l->want);
		} else if (f->type == T_ACK_OTHER) {
			logmsg("boot: a 0x33 acknowledgement (counter %u), not used",
			       f->n >= 2 ? le16(f->data) : 0);
		}
		return;
	}
	if (l->st != LINK_RUN)
		return;
	/* SPEC 3.3, A1: the checksum was good on the received bytes; the switch
	 * decides whether DATA is de-obfuscated (Q3 settles it) */
	rt.type = f->type;
	rt.len_field = f->len_field;
	rt.n = f->n;
	memcpy(rt.data, f->data, f->n);
	if (l->deobfuscate)
		dsp_deobfuscate(rt.data, rt.n);
	if (f->type == T_TICK)
		l->last_tick_boot_ns = boot_ns();
	if (l->runtime)
		l->runtime(l->runtime_ctx, &rt);
}

/* Wait up to timeout_ms for bytes and feed them; -1 when the device ended. */
int link_pump(struct dev *d, struct fdec *dec, struct link *l, int timeout_ms)
{
	struct pollfd pf = { .fd = d->fd, .events = POLLIN };
	uint8_t buf[8192];
	ssize_t k;
	int r;

	r = poll(&pf, 1, timeout_ms < 0 ? 0 : timeout_ms);
	if (r < 0)
		return errno == EINTR ? 0 : -1;
	if (r == 0)
		return 0;
	while ((k = dev_read(d, buf, sizeof(buf))) > 0)
		fdec_feed(dec, buf, (size_t)k, link_on_frame, l);
	return k < 0 ? -1 : 0;
}

/* 1 acked, 0 the time is up (or stop), -1 the device ended */
static int wait_ack(struct dev *d, struct fdec *dec, struct link *l, int64_t until,
		    volatile sig_atomic_t *stop)
{
	while (!l->acked) {
		int64_t left = until - mono_ns();

		if (left <= 0 || (stop && *stop))
			return 0;
		left = (left + 999999) / 1000000;       /* round up: wait out the last ms */
		if (link_pump(d, dec, l, (int)left) < 0)
			return -1;
	}
	return 1;
}

static int send_slot(struct dev *d, const struct dsp_image *im, const uint8_t *bootinfo,
		     const struct slot *s, int i)
{
	static uint8_t data[2 + FRAG_CHUNK];

	if (i == 0)
		return dev_send(d, T_BOOTINFO, bootinfo, BOOTINFO_LEN);
	put16(data, (uint16_t)i);
	memcpy(data + 2, im->buf + IMG_HDR + s[i - 1].off, s[i - 1].len);
	return dev_send(d, T_FRAGMENT, data, 2u + s[i - 1].len);
}

int dsp_boot(struct dev *d, struct fdec *dec, struct link *l, const struct dsp_image *im,
	     const uint8_t bootinfo[BOOTINFO_LEN], const struct slot *s, int nslots,
	     const struct boot_cfg *cfg, volatile sig_atomic_t *stop)
{
	int64_t t0 = mono_ns(), total_end = t0 + (int64_t)cfg->total_ms * 1000000;
	int64_t bt, cnt;
	int i, syncs = 0, resends = 0;

	l->st = LINK_BOOT;
	if (dev_boottime(d, &bt, &cnt) >= 0)
		trace_note(l->trace, "boottime_ns=%lld arch_counter=%lld", (long long)bt,
			   (long long)cnt);
	trace_note(l->trace, "boot: %d slots", nslots);
	for (i = 0; i <= nslots; i++) {         /* strictly stop-and-wait (A5) */
		int retry, got = 0;

		l->want = (uint16_t)i;
		l->want_type = i == 0 ? T_ACK_INFO : T_ACK_FRAG;
		l->acked = 0;
		if (send_slot(d, im, bootinfo, s, i))
			goto fail;
		for (retry = 0; retry < cfg->retries; retry++) {
			int64_t until = mono_ns() + ((int64_t)cfg->ack_wait_ms << retry) * 1000000;
			int k;

			if (until > total_end)
				until = total_end;
			got = wait_ack(d, dec, l, until, stop);
			if (got)
				break;
			if (stop && *stop) {
				logmsg("boot: stopped");
				goto fail;
			}
			if (mono_ns() >= total_end) {
				logmsg("boot failed: over the %d ms budget", cfg->total_ms);
				goto fail;
			}
			if (retry == cfg->retries - 1)
				break;          /* the last wait failed */
			dbg("boot: no ack for %d within %d ms", i, cfg->ack_wait_ms << retry);
			trace_note(l->trace, "no ack for %d (wait %d)", i, retry);
			if (i == 0) {
				/* A2: syncs, a pause of 500 ms * retry number (still
				 * listening), then boot-info again unless acked */
				int64_t pause_end = mono_ns() +
					(int64_t)cfg->sync_pause_ms * (retry + 1) * 1000000;

				for (k = 0; k < cfg->syncs; k++, syncs++)
					if (dev_send_cmd(d, CMD_SYNC))
						goto fail;
				if (pause_end > total_end)
					pause_end = total_end;
				got = wait_ack(d, dec, l, pause_end, stop);
				if (got)
					break;
				if (got < 0 || (stop && *stop))
					goto fail;
				if (mono_ns() >= total_end) {
					logmsg("boot failed: over the %d ms budget", cfg->total_ms);
					goto fail;
				}
			}
			resends++;
			if (send_slot(d, im, bootinfo, s, i))  /* A2: the same frame again */
				goto fail;
		}
		if (got < 0)
			goto fail;
		if (!got) {
			logmsg("boot failed: no ack for frame %d after %d waits", i, cfg->retries);
			goto fail;
		}
		if (i == 0)
			logmsg("receiver speaks: boot ack word 0x%04x", l->ack_word2);
	}
	l->st = LINK_RUN;
	logmsg("DSP booted: %d slots in %lld ms (%d sync commands, %d frames sent again)",
	       nslots, (long long)((mono_ns() - t0) / 1000000), syncs, resends);
	trace_note(l->trace, "boot done");
	return 0;
fail:
	if (d->ended)
		logmsg("boot failed: the device ended");
	trace_note(l->trace, "boot failed");
	l->st = LINK_OFF;
	return -1;
}

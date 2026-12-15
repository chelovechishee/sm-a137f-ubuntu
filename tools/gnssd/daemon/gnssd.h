/* SPDX-License-Identifier: GPL-2.0-or-later */
/*
 * a13-gnssd: our own GNSS host for the SM-A137F (MT6768).
 * Device, framing, image, boot, trace and link declarations.
 *
 * Clean-room: written from the specification SPEC.md (v1) and
 * WRITER-BRIEF.md only, plus public standards. No vendor code or bytes.
 */
#ifndef A13_GNSSD_H
#define A13_GNSSD_H

#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <sys/types.h>

/* ---- util.c ---- */
extern int g_verbose;
void logmsg(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
void dbg(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
int64_t mono_ns(void);
int64_t boot_ns(void);
double mono_s(void);
const char *env_str(const char *name, const char *def);
double env_num(const char *name, double def);
int hex_decode(const char *s, uint8_t *out, size_t n);
void hex_encode(const uint8_t *p, size_t n, char *out);

/* ---- sha256.c (FIPS 180-4) ---- */
struct sha256 { uint32_t h[8]; uint64_t len; uint8_t buf[64]; size_t n; };
void sha256_init(struct sha256 *s);
void sha256_update(struct sha256 *s, const void *p, size_t n);
void sha256_final(struct sha256 *s, uint8_t out[32]);
void sha256(const void *p, size_t n, uint8_t out[32]);

/* ---- frame.c: SPEC 3 ---- */
#define FR_SYNC_A 0xAA
#define FR_SYNC_B 0xF0
#define FR_END_B 0x0F
#define FR_ESC 0xDE
#define FR_ESC_AA 0xDF
#define FR_ESC_DE 0xE0
#define FR_ID_HI 0xFE
#define FR_MAX_DATA 4091                /* 12-bit LEN minus ID and CHECKSUM */
#define FR_MAX_WIRE (4 + 2 * (FR_MAX_DATA + 6))

struct frame {
	uint8_t type;
	uint16_t len_field;             /* LEN as received, top bits included */
	size_t n;                       /* DATA bytes */
	uint8_t data[FR_MAX_DATA];
};

struct fdec_stats {
	uint64_t frames, bad_sum, bad_len, bad_id, bad_esc, resync, overflow, junk;
};

struct fdec {
	int st;
	size_t n;
	uint8_t body[FR_MAX_DATA + 8];
	struct frame f;
	struct fdec_stats s;
};

typedef void (*frame_cb)(void *ctx, const struct frame *f);

uint16_t frame_checksum(const uint8_t *p, size_t n);
size_t frame_encode(uint8_t type, const uint8_t *data, size_t n, uint8_t *out, size_t cap);
size_t frame_encode_hi(uint8_t type, uint8_t len_hi, const uint8_t *data, size_t n, uint8_t *out,
		       size_t cap);
size_t stuffed_extra(const uint8_t *p, size_t n);
void fdec_init(struct fdec *d);
void fdec_feed(struct fdec *d, const uint8_t *p, size_t n, frame_cb cb, void *ctx);
void dsp_deobfuscate(uint8_t *p, size_t n);
void dsp_obfuscate(uint8_t *p, size_t n);

/* message types used in phase 1 (SPEC 5, 7) */
#define T_CMD 0x05
#define T_BOOTINFO 0x08
#define T_FRAGMENT 0x0C
#define T_TICK 0x28
#define T_ACK_INFO 0x31               /* acks boot-info (SPEC 5.4) */
#define T_ACK_FRAG 0x32               /* acks a fragment (v1.1, A4) */
#define T_ACK_OTHER 0x33              /* a third ack kind: logged */
#define T_HOST_MAX 0x1C               /* host types 0x00-0x1C; 0x1D never sent (A8) */
#define CMD_STOP 0
#define CMD_SLEEP 1
#define CMD_WAKE 2
#define CMD_SYNC 4

/* ---- trace.c ---- */
struct trace { int fd; };
int trace_open(struct trace *t, const char *path);
void trace_frame(struct trace *t, char dir, uint8_t type, uint8_t len_hi, const uint8_t *data,
		 size_t n);
void trace_note(struct trace *t, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
void trace_close(struct trace *t);

/* ---- dev.c: SPEC 2 ---- */
#define STPGPS_IOC_COCLOCK 11
#define STPGPS_IOC_STATUS 13
#define STPGPS_IOC_BOOTTIME 28
#define STPGPS_STATUS_RESET 889
#define STPGPS_STATUS_RESETTING 888

struct dev {
	int fd;
	int is_sock;                    /* a test device: a unix socket */
	uint64_t rx, tx;
	int ended;                      /* EIO, EOF or status 889 seen */
	int reset;                      /* the status ioctl said 889 */
	struct trace *trace;
};

extern int g_dev_opens, g_dev_closes;
int dev_open(struct dev *d, const char *path, struct trace *t);
ssize_t dev_read(struct dev *d, uint8_t *buf, size_t n);   /* >0, 0 = none, -1 = ended */
int dev_write(struct dev *d, const uint8_t *p, size_t n);
int dev_send(struct dev *d, uint8_t type, const uint8_t *data, size_t n);
int dev_send_cmd(struct dev *d, uint16_t cmd);
int dev_status(struct dev *d);
int dev_coclock(struct dev *d);
int dev_boottime(struct dev *d, int64_t *boottime_ns, int64_t *counter);
void dev_close(struct dev *d);

/* ---- image.c: SPEC 4 ---- */
#define IMG_HDR 8
struct image_cfg {
	char lib[512];
	uint64_t off;
	size_t len;
	uint8_t lib_sha[32], reg_sha[32];
};
struct dsp_image {
	uint8_t *buf;                   /* the whole region, header included */
	size_t len;
	uint8_t sha[32];                /* the region's sha256 */
	uint16_t words, load, exec, key;
};
int image_cfg_env(struct image_cfg *c, char *err, size_t errlen);
int image_parse(struct dsp_image *im, uint8_t *buf, size_t len, char *err, size_t errlen);
int image_load(const struct image_cfg *c, struct dsp_image *im, char *err, size_t errlen);
void image_free(struct dsp_image *im);

/* ---- boot.c: SPEC 5 ---- */
#define BOOTINFO_LEN 106
#define FRAG_CHUNK 1400
#define FRAG_LIMIT 1413
#define FRAG_HALF 700
#define MAX_SLOTS 256

struct slot { uint32_t off; uint16_t len; };
int boot_slots(const uint8_t *code, size_t n, struct slot *s, int max);
struct bootinfo_meta { uint8_t region_sha[32]; int coclock; };
int bootinfo_template_load(const char *path, uint8_t out[BOOTINFO_LEN], struct bootinfo_meta *m,
			   char *err, size_t errlen);
void bootinfo_build(const uint8_t tmpl[BOOTINFO_LEN], const struct dsp_image *im, int nslots,
		    uint8_t out[BOOTINFO_LEN]);

enum link_state { LINK_OFF, LINK_BOOT, LINK_RUN };

struct link {
	enum link_state st;
	int deobfuscate;                /* SPEC 3.3 switch */
	uint16_t want;                  /* the counter an ack must echo */
	uint8_t want_type;              /* 0x31 for boot-info, 0x32 for a fragment */
	int acked;
	int got_first_ack;
	uint16_t ack_word2;             /* second word of the first ack (Q7) */
	uint64_t rx_types[256];
	uint64_t ignored;
	uint64_t rx_frames;
	struct trace *trace;
	void (*runtime)(void *ctx, const struct frame *f);  /* LINK_RUN frames */
	void *runtime_ctx;
	int64_t last_tick_boot_ns;      /* type 0x28 arrival, CLOCK_BOOTTIME */
};

struct boot_cfg {
	int ack_wait_ms;                /* 200: budgets 200 * 2^retry */
	int retries;                    /* 5 waits per frame */
	int syncs;                      /* 3 sync commands after a boot-info timeout */
	int sync_pause_ms;              /* 500: then a pause of 500 ms * retry number */
	int total_ms;                   /* the whole download's budget */
};

void link_init(struct link *l, struct trace *t, int deobfuscate);
void link_on_frame(void *ctx, const struct frame *f);
int link_pump(struct dev *d, struct fdec *dec, struct link *l, int timeout_ms);
int dsp_boot(struct dev *d, struct fdec *dec, struct link *l, const struct dsp_image *im,
	     const uint8_t bootinfo[BOOTINFO_LEN], const struct slot *s, int nslots,
	     const struct boot_cfg *cfg, volatile sig_atomic_t *stop);

/* ---- meas.c: phase 2 stubs (spec v2) ---- */
struct nav;
void meas_on_runtime_frame(struct nav *nv, const struct frame *f);
int ctl_start_tracking(struct dev *d, struct nav *nv);
int ctl_aiding(struct dev *d, struct nav *nv);
int ctl_clock_aiding(struct dev *d, double drift_mps);
int ctl_time_set(struct dev *d, int week, double tow);
int ctl_sleep(struct dev *d);
int ctl_wake(struct dev *d);

#endif

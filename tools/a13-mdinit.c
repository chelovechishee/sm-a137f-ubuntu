// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * a13-mdinit: starts the MT6768's modem and serves its file system, in
 * place of Android's closed ccci_mdinit (with its ccci_fsd inside).
 *
 * Start: the boot data (CCCI_IOC_SET_BOOT_DATA: mdlog mode, SBP code, rat
 * string; empty = what the image supports), then CCCI_IOC_DO_START_MD,
 * which the kernel takes only from a task named "ccci_mdinit"
 * (eccci/fsm/ccci_fsm_ioctl.c). The kernel does the handshakes and sends
 * the runtime data itself; the modem image is already loaded by LK.
 *
 * File system: the modem keeps its NVRAM (calibration, IMEI, network
 * settings) as files on the AP and asks for them on /dev/ccci_fs with
 * MediaTek's FS API: FS_Open, FS_Read, FS_FindFirst... on paths like
 * "Z:\NVRAM\NVD_DATA\...", in UCS-2. The protocol, as read on the wire
 * and in the driver (eccci/port/port_proxy.c):
 *   packet   ccci_header (16 bytes; data[1] = length of the packet,
 *            reserved = buffer slot 0..4; data[0] bit 31 set: more
 *            fragments follow, bit 30: the packet woke the AP) + u32 op id
 *            + payload; a fragment after the first repeats header and op
 *            id, its payload continues the previous one.
 *   request  op id (0x1001 Open ... 0x1025 GetFileDetail), u32 argc, then
 *            argc arguments of u32 length + data padded to 4 bytes
 *   answer   0xffff0000 | op id, u32 count, values in the same form, the
 *            first the return value (>= 0, or MediaTek's FS error code);
 *            data[0] bit 31 set: more fragments follow, 0xd80 bytes of
 *            payload per fragment
 * Time: as Android's mdinit, /dev/ccci_ipc_5 stays open with the time zone
 * set on it (without it the modem asserts some 45 s after READY), and a
 * change of the clock (timesyncd, a time zone) is told to the modem, which
 * the kernel then sends the time. The kernel tells the clock watchers of
 * every resume as of a clock set; a resume moves the realtime clock
 * against CLOCK_MONOTONIC only, so it is told apart by CLOCK_BOOTTIME and
 * the modem is not sent the time for it.
 *
 * The drives, as Android's mdinit maps them (DRIVE below):
 *   Z: nvdata/md   X: protect_f/md   Y: protect_s/md   V: nvdata/md_cmn
 *   P: nvcfg   W: the DSP image (/vendor/firmware/dsp_<postfix>.bin)
 *   R: /vendor/etc/md   T: /vendor/etc/mdota   U, Q, S: data and logs
 *
 *   a13-mdinit [-r ROOT] [-v] [-w PORT]...
 *     ROOT: where the drives are (/var/lib/a13-md)
 *     -w: also open /dev/PORT and print what the modem sends there
 */
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <fnmatch.h>
#include <poll.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/timerfd.h>
#include <time.h>
#include <unistd.h>

#define CCCI_IOC_MAGIC 'C'
#define CCCI_IOC_GET_MD_STATE _IOR(CCCI_IOC_MAGIC, 1, unsigned int)
#define CCCI_IOC_DO_START_MD _IO(CCCI_IOC_MAGIC, 13)
#define CCCI_IOC_SET_BOOT_DATA _IOW(CCCI_IOC_MAGIC, 47, unsigned int[16])

/* the CCB (the modem's shared-memory buffers), eccci/inc/ccci_core.h */
struct ccb_config {
	uint32_t user_id;
	uint8_t core_id;
	uint32_t dl_page, ul_page, dl_buff, ul_buff;
};
struct ccb_ctrl_info { uint32_t user_id, ctrl_offset, ctrl_addr, ctrl_length; };
#define CCCI_IOC_GET_CCB_CONFIG_LENGTH _IOR(CCCI_IOC_MAGIC, 63, unsigned int)
#define CCCI_IOC_GET_CCB_CONFIG _IOWR(CCCI_IOC_MAGIC, 64, struct ccb_config)
#define CCCI_IOC_CCB_CTRL_INFO _IOWR(CCCI_IOC_MAGIC, 71, struct ccb_ctrl_info)
/* the time service on /dev/ccci_ipc_5 (eccci/port/port_ipc.c) */
#define CCCI_IPC_UPDATE_TIME _IO('P', 4)
#define CCCI_IPC_UPDATE_TIMEZONE _IO('P', 6)

/* MediaTek FS error codes */
#define FS_NO_ERROR 0
#define FS_PARAM_ERROR -2
#define FS_INVALID_FILENAME -3
#define FS_TOO_MANY_FILES -5
#define FS_NO_MORE_FILES -6
#define FS_FILE_NOT_FOUND -9
#define FS_INVALID_FILE_HANDLE -10
#define FS_UNSUPPORTED_DRIVER_FUNCTION -12
#define FS_ACCESS_DENIED -16
#define FS_GENERAL_FAILURE -18
#define FS_PATH_NOT_FOUND -19
#define FS_DISK_FULL -22
#define FS_FILE_EXISTS -36

/* FS_Open flags */
#define FS_READ_ONLY 0x100
#define FS_OPEN_DIR 0x800
#define FS_CREATE 0x10000
#define FS_CREATE_ALWAYS 0x20000
#define FS_NONBLOCK_MODE 0x10000000

/* attributes */
#define FS_ATTR_READ_ONLY 0x01
#define FS_ATTR_DIR 0x10
#define FS_ATTR_ARCHIVE 0x20

#define HDR 16
#define FRAG 0xd80		/* payload per answer fragment */
#define SLOTS 5
#define MSG_MAX 0x4014
#define MAX_ARGS 8
#define HANDLES 128
#define PATH_MAX_A 4096

struct ccci_header {
	uint32_t data[2];
	uint16_t channel;
	uint16_t seq;
	uint32_t reserved;
} __attribute__((packed));

static const char *root = "/var/lib/a13-md";
static int verbose;
static int fs_fd = -1;

static const struct {
	const char *prefix, *dir;	/* dir: relative to root, or absolute */
} DRIVE[] = {
	{ "Z:", "nvdata/md" },
	{ "X:", "protect_f" },
	{ "Y:", "protect_s" },
	{ "W:", "/vendor/firmware" },
	{ "V:", "nvdata/md_cmn" },
	{ "U:", "data/mdlpm" },
	{ "T:", "/vendor/etc/mdota" },
	{ "P:", "nvcfg" },
	{ "R:", "/vendor/etc/md" },
	{ "Q:", "data/vendor_de_md" },
	{ "S:", "data/log" },
};

static void say(const char *fmt, ...)
{
	va_list a;
	va_start(a, fmt);
	vfprintf(stderr, fmt, a);
	va_end(a);
	fputc('\n', stderr);
}

static int fs_err(int e)
{
	switch (e) {
	case ENOENT:
		return FS_FILE_NOT_FOUND;
	case EMFILE:
		return FS_TOO_MANY_FILES;
	case EACCES:
	case EPERM:
	case EROFS:
		return FS_ACCESS_DENIED;
	case EEXIST:
		return FS_FILE_EXISTS;
	case ENOSPC:
		return FS_DISK_FULL;
	default:
		return FS_GENERAL_FAILURE;
	}
}

/* ---- paths ---- */

static char dsp_postfix[64];

/* UCS-2 (low bytes) → C, '\' → '/', no "..": as Android's FS_ConvWcsToCs */
static int wcs_to_cs(const uint8_t *w, uint32_t len, char *out, size_t max)
{
	size_t n = 0;
	for (uint32_t i = 0; i + 1 < len || (i < len && len == 1); i += 2) {
		char c = w[i];
		if (!c)
			break;
		if (n + 1 >= max)
			return -1;
		if (c == '\\')
			c = '/';
		if (c == '.' && n && out[n - 1] == '.')
			return -1;
		out[n++] = c;
	}
	out[n] = 0;
	return (int)n;
}

/* "Z:\NVRAM\x" → ROOT/nvdata/md/NVRAM/x; returns the drive index or < 0 */
static int map_path(const uint8_t *w, uint32_t len, char *path, size_t max)
{
	char cs[PATH_MAX_A];
	if (wcs_to_cs(w, len, cs, sizeof cs) < 0)
		return FS_INVALID_FILENAME;
	for (unsigned i = 0; i < sizeof DRIVE / sizeof DRIVE[0]; i++) {
		size_t pl = strlen(DRIVE[i].prefix);
		if (strncasecmp(cs, DRIVE[i].prefix, pl))
			continue;
		const char *rest = cs + pl;
		int n;
		if (DRIVE[i].dir[0] == '/')
			n = snprintf(path, max, "%s%s", DRIVE[i].dir, rest);
		else
			n = snprintf(path, max, "%s/%s%s", root, DRIVE[i].dir, rest);
		if (n < 0 || (size_t)n >= max)
			return FS_INVALID_FILENAME;
		return (int)i;
	}
	say("fs: no drive for \"%s\"", cs);
	return FS_PATH_NOT_FOUND;
}

/* ---- handles ---- */

static struct {
	int fd;
	char *name;
} H[HANDLES + 1];

static struct {
	DIR *d;
	char dir[PATH_MAX_A], pattern[256];
	uint8_t attr, mask;
} F[HANDLES + 1];

static int handle_ok(uint32_t h)
{
	return h >= 1 && h <= HANDLES && H[h].name;
}

/* ---- answers ---- */

struct out {
	uint32_t n;
	struct {
		uint32_t len;
		const void *p;
	} v[MAX_ARGS];
};

static void put(struct out *o, const void *p, uint32_t len)
{
	if (o->n < MAX_ARGS) {
		o->v[o->n].len = len;
		o->v[o->n].p = p;
		o->n++;
	}
}

static uint8_t answer[MSG_MAX * 2];

static void send_answer(const struct ccci_header *req, uint32_t op, struct out *o)
{
	/* the body after the op id: count, values */
	size_t b = 0;
	memcpy(answer + b, &o->n, 4);
	b += 4;
	for (uint32_t i = 0; i < o->n; i++) {
		uint32_t len = o->v[i].len, pad = (len + 3) & ~3u;
		if (b + 4 + pad > sizeof answer) {
			say("fs: answer too long for op 0x%x", op);
			return;
		}
		memcpy(answer + b, &len, 4);
		b += 4;
		memcpy(answer + b, o->v[i].p, len);
		memset(answer + b + len, 0, pad - len);
		b += pad;
	}
	uint32_t aop = 0xffff0000u | (op & 0xffff);
	static uint8_t pkt[HDR + 4 + FRAG];
	for (size_t off = 0; off < b || off == 0;) {
		size_t chunk = b - off > FRAG ? FRAG : b - off;
		struct ccci_header h = *req;
		h.data[0] = (off + chunk < b) ? 0x80000000u : 0;
		h.data[1] = HDR + 4 + chunk;
		memcpy(pkt, &h, HDR);
		memcpy(pkt + HDR, &aop, 4);
		memcpy(pkt + HDR + 4, answer + off, chunk);
		ssize_t w = write(fs_fd, pkt, HDR + 4 + chunk);
		if (w != (ssize_t)(HDR + 4 + chunk))
			say("fs: write %zd of %zu: %s", w, HDR + 4 + chunk, strerror(errno));
		off += chunk;
		if (!chunk)
			break;
	}
}

/* ---- operations ---- */

static uint32_t u32(const uint8_t *p)
{
	uint32_t v;
	memcpy(&v, p, 4);
	return v;
}

/* FS_DOSDirEntry, 0x34 bytes */
struct dos_entry {
	char name[8], ext[3];
	uint8_t attr, nt_reserved, create_tenth;
	uint32_t create_datetime;
	uint16_t access_date, cluster_hi;
	uint32_t datetime;
	uint16_t cluster;
	uint32_t size, cluster2, index, stamp, drive, serial;
} __attribute__((packed));

static uint32_t dos_time(time_t t)
{
	struct tm tm;
	localtime_r(&t, &tm);
	return (uint32_t)((tm.tm_year - 80) & 0x7f) << 25 | (uint32_t)(tm.tm_mon + 1) << 21 |
	       (uint32_t)tm.tm_mday << 16 | (uint32_t)tm.tm_hour << 11 |
	       (uint32_t)tm.tm_min << 5 | (uint32_t)(tm.tm_sec / 2);
}

static uint8_t attr_of(const struct stat *st)
{
	uint8_t a = S_ISDIR(st->st_mode) ? FS_ATTR_DIR : FS_ATTR_ARCHIVE;
	if (!(st->st_mode & S_IWUSR))
		a |= FS_ATTR_READ_ONLY;
	return a;
}

static void fill_entry(struct dos_entry *e, const char *name, const struct stat *st)
{
	memset(e, 0, sizeof *e);
	const char *dot = strrchr(name, '.');
	size_t bl = dot && dot != name ? (size_t)(dot - name) : strlen(name);
	memset(e->name, ' ', 8);
	memset(e->ext, ' ', 3);
	memcpy(e->name, name, bl > 8 ? 8 : bl);
	if (dot && dot != name)
		memcpy(e->ext, dot + 1, strlen(dot + 1) > 3 ? 3 : strlen(dot + 1));
	e->attr = attr_of(st);
	e->create_datetime = e->datetime = dos_time(st->st_mtime);
	e->size = S_ISDIR(st->st_mode) ? 0 : (uint32_t)st->st_size;
}

/* the next entry of a search, into entry and the UCS-2 name */
static int find_step(int h, struct dos_entry *e, uint8_t *wname, uint32_t wmax)
{
	struct dirent *d;
	while ((d = readdir(F[h].d))) {
		if (!strcmp(d->d_name, ".") || !strcmp(d->d_name, ".."))
			continue;
		if (fnmatch(F[h].pattern, d->d_name, FNM_CASEFOLD))
			continue;
		char p[PATH_MAX_A * 2];
		struct stat st;
		snprintf(p, sizeof p, "%s/%s", F[h].dir, d->d_name);
		if (stat(p, &st))
			continue;
		uint8_t a = attr_of(&st);
		/* MediaTek: the entry's attributes, less those in mask, must
		 * include attr */
		if ((a & ~F[h].mask & F[h].attr) != F[h].attr && F[h].attr)
			continue;
		if ((a & FS_ATTR_DIR) && !(F[h].attr & FS_ATTR_DIR) && (F[h].mask & FS_ATTR_DIR))
			continue;
		fill_entry(e, d->d_name, &st);
		memset(wname, 0, wmax);
		for (uint32_t i = 0; d->d_name[i] && 2 * i + 2 < wmax; i++)
			wname[2 * i] = (uint8_t)d->d_name[i];
		return 0;
	}
	return FS_NO_MORE_FILES;
}

static int32_t r0;		/* the return value of the last operation */

static void handle_msg(uint8_t *m, size_t len)
{
	struct ccci_header *req = (struct ccci_header *)m;
	if (len < HDR + 8) {
		say("fs: short message %zu", len);
		return;
	}
	uint32_t op = u32(m + HDR), argc = u32(m + HDR + 4);
	uint32_t alen[MAX_ARGS] = { 0 };
	uint8_t *arg[MAX_ARGS] = { 0 };
	size_t p = HDR + 8;
	for (uint32_t i = 0; i < argc && i < MAX_ARGS; i++) {
		if (p + 4 > len)
			break;
		alen[i] = u32(m + p);
		arg[i] = m + p + 4;
		p += 4 + ((alen[i] + 3) & ~3u);
		if (p > len) {
			say("fs: op 0x%x: argument %u past the end", op, i);
			return;
		}
	}
#define A32(i) (arg[i] && alen[i] >= 4 ? u32(arg[i]) : 0)

	static uint8_t data[MSG_MAX];
	static struct dos_entry ent;
	static uint8_t wname[1024];
	uint32_t v1 = 0;
	struct out o = { 0 };
	char path[PATH_MAX_A], path2[PATH_MAX_A];
	struct stat st;
	int d;
	r0 = FS_NO_ERROR;
	put(&o, &r0, 4);

	switch (op) {
	case 0x1001:		/* Open (path, flags) */
	case 0x1011:		/* OpenHint (path, flags, hint) */
		d = map_path(arg[0], alen[0], path, sizeof path);
		if (d < 0) {
			r0 = d;
		} else {
			uint32_t f = A32(1);
			int fl = (f & FS_READ_ONLY) ? O_RDONLY : O_RDWR;
			if (f & FS_CREATE)
				fl = O_RDWR | O_CREAT;
			if (f & FS_CREATE_ALWAYS)
				fl = O_RDWR | O_CREAT | O_TRUNC;
			if (f & FS_NONBLOCK_MODE)
				fl |= O_NONBLOCK;
			if (!strcmp(DRIVE[d].prefix, "W:"))
				snprintf(path, sizeof path, "%s/dsp_%s.bin", DRIVE[d].dir, dsp_postfix);
			int h;
			for (h = 1; h <= HANDLES && H[h].name; h++)
				;
			if (h > HANDLES) {
				r0 = FS_TOO_MANY_FILES;
			} else {
				int fd = open(path, fl | O_CLOEXEC, 0660);
				if (fd < 0) {
					r0 = fs_err(errno);
				} else {
					H[h].fd = fd;
					H[h].name = strdup(path);
					r0 = h;
				}
			}
			if (verbose || r0 < 0)
				say("fs: open %s 0x%x → %d", path, f, r0);
		}
		if (op == 0x1011 && arg[2])
			put(&o, arg[2], alen[2] > 8 ? 8 : alen[2]);
		break;
	case 0x1002:		/* Seek (handle, offset, whence) */
		if (!handle_ok(A32(0))) {
			r0 = FS_INVALID_FILE_HANDLE;
		} else {
			off_t r = lseek(H[A32(0)].fd, (int32_t)A32(1), (int)A32(2));
			r0 = r < 0 ? fs_err(errno) : (int32_t)r;
		}
		break;
	case 0x1003: {		/* Read (handle, length) → ret, read, data */
		uint32_t n = A32(1);
		if (n > sizeof data - 64)
			n = sizeof data - 64;
		ssize_t r = -1;
		if (!handle_ok(A32(0)))
			r0 = FS_INVALID_FILE_HANDLE;
		else if ((r = read(H[A32(0)].fd, data, n)) < 0)
			r0 = fs_err(errno);
		v1 = r > 0 ? (uint32_t)r : 0;
		put(&o, &v1, 4);
		put(&o, data, v1);
		break;
	}
	case 0x1004: {		/* Write (handle, data, length) → ret, written */
		uint32_t n = A32(2);
		if (n > alen[1])
			n = alen[1];
		ssize_t r = -1;
		if (!handle_ok(A32(0)))
			r0 = FS_INVALID_FILE_HANDLE;
		else if ((r = write(H[A32(0)].fd, arg[1], n)) < 0)
			r0 = fs_err(errno);
		v1 = r > 0 ? (uint32_t)r : 0;
		put(&o, &v1, 4);
		break;
	}
	case 0x1005:		/* Close (handle) */
		if (!handle_ok(A32(0))) {
			r0 = FS_INVALID_FILE_HANDLE;
		} else {
			fsync(H[A32(0)].fd);
			close(H[A32(0)].fd);
			free(H[A32(0)].name);
			H[A32(0)].name = NULL;
		}
		break;
	case 0x1006:		/* CloseAll */
	case 0x1017:		/* Shutdown */
		for (int h = 1; h <= HANDLES; h++)
			if (H[h].name) {
				fsync(H[h].fd);
				close(H[h].fd);
				free(H[h].name);
				H[h].name = NULL;
			}
		if (op == 0x1017)
			o.n = 0;
		break;
	case 0x1007:		/* CreateDir (path) */
		if ((d = map_path(arg[0], alen[0], path, sizeof path)) < 0)
			r0 = d;
		else if (mkdir(path, 0770))
			r0 = fs_err(errno);
		break;
	case 0x1008:		/* RemoveDir (path) */
		if ((d = map_path(arg[0], alen[0], path, sizeof path)) < 0)
			r0 = d;
		else if (rmdir(path))
			r0 = fs_err(errno);
		break;
	case 0x1009:		/* GetFileSize (handle) → ret, size */
		if (!handle_ok(A32(0)))
			r0 = FS_INVALID_FILE_HANDLE;
		else if (fstat(H[A32(0)].fd, &st))
			r0 = fs_err(errno);
		else
			v1 = (uint32_t)st.st_size;
		put(&o, &v1, 4);
		break;
	case 0x100b:		/* Rename (path, new path) */
		if ((d = map_path(arg[0], alen[0], path, sizeof path)) < 0 ||
		    (d = map_path(arg[1], alen[1], path2, sizeof path2)) < 0)
			r0 = d;
		else if (rename(path, path2))
			r0 = fs_err(errno);
		break;
	case 0x100f:		/* Delete (path) */
		if ((d = map_path(arg[0], alen[0], path, sizeof path)) < 0)
			r0 = d;
		else if (unlink(path))
			r0 = fs_err(errno);
		break;
	case 0x1010:		/* GetAttributes (path) → attributes */
		if ((d = map_path(arg[0], alen[0], path, sizeof path)) < 0)
			r0 = d;
		else if (stat(path, &st))
			r0 = fs_err(errno);
		else
			r0 = attr_of(&st);
		break;
	case 0x1012: {		/* FindFirst (pattern, attr, mask, entry, name, max) */
		uint32_t max = A32(5);
		if ((d = map_path(arg[0], alen[0], path, sizeof path)) < 0) {
			r0 = d;
		} else {
			int h;
			for (h = 1; h <= HANDLES && F[h].d; h++)
				;
			char *slash = strrchr(path, '/');
			if (h > HANDLES || !slash) {
				r0 = h > HANDLES ? FS_TOO_MANY_FILES : FS_PARAM_ERROR;
			} else {
				*slash = 0;
				snprintf(F[h].dir, sizeof F[h].dir, "%s", path);
				snprintf(F[h].pattern, sizeof F[h].pattern, "%s", slash + 1);
				F[h].attr = arg[1] ? arg[1][0] : 0;
				F[h].mask = arg[2] ? arg[2][0] : 0;
				F[h].d = opendir(F[h].dir);
				if (!F[h].d) {
					r0 = fs_err(errno) == FS_FILE_NOT_FOUND ? FS_PATH_NOT_FOUND : fs_err(errno);
				} else {
					uint32_t wmax = max ? 2 * max + 2 : 0;
					if (wmax > sizeof wname)
						wmax = sizeof wname;
					r0 = find_step(h, &ent, wname, wmax);
					if (r0 == 0) {
						r0 = h;
					} else {
						closedir(F[h].d);
						F[h].d = NULL;
					}
					put(&o, &ent, sizeof ent);
					put(&o, wname, wmax);
				}
			}
			if (verbose)
				say("fs: findfirst %s/%s → %d", F[h <= HANDLES ? h : 0].dir,
				    F[h <= HANDLES ? h : 0].pattern, r0);
		}
		if (o.n == 1) {
			memset(&ent, 0, sizeof ent);
			put(&o, &ent, sizeof ent);
			put(&o, wname, 0);
		}
		break;
	}
	case 0x1013: {		/* FindNext (handle, entry, name, max) */
		uint32_t h = A32(0), max = A32(3), wmax = max ? 2 * max + 2 : 0;
		if (wmax > sizeof wname)
			wmax = sizeof wname;
		memset(&ent, 0, sizeof ent);
		if (h < 1 || h > HANDLES || !F[h].d)
			r0 = FS_INVALID_FILE_HANDLE;
		else
			r0 = find_step(h, &ent, wname, wmax);
		put(&o, &ent, sizeof ent);
		put(&o, wname, wmax);
		break;
	}
	case 0x1014: {		/* FindClose (handle) */
		uint32_t h = A32(0);
		if (h < 1 || h > HANDLES || !F[h].d) {
			r0 = FS_INVALID_FILE_HANDLE;
		} else {
			closedir(F[h].d);
			F[h].d = NULL;
		}
		break;
	}
	case 0x100e: {		/* GetDiskInfo (drive, flags) → ret, FS_DiskInfo */
		/* as Android's: of the Z: drive whatever is asked, 512-byte
		 * sectors, clusters of the block size, and 512 free clusters
		 * always */
		static uint32_t di[0x54 / 4];
		struct statvfs sv;
		memset(di, 0, sizeof di);
		snprintf(path, sizeof path, "%s/%s", root, DRIVE[0].dir);
		if (statvfs(path, &sv)) {
			r0 = -1;
		} else {
			di[0x30 / 4] = 512;
			di[0x34 / 4] = (uint32_t)(sv.f_bsize / 512);
			di[0x38 / 4] = (uint32_t)sv.f_blocks;
			di[0x40 / 4] = 512;
		}
		put(&o, di, sizeof di);
		break;
	}
	case 0x1022: {		/* CMPT_Read (path, params): open, size, seek, read, close in one */
		/* params, u32 words: 0 steps wanted (1 open, 2 size, 4 seek,
		 * 8 read, 0x10 close), 1 steps done, 2 error, 3 open flags,
		 * 4 size, 5 offset, 6 whence, 7 (the modem's buffer), 8 length,
		 * 9 read; the answer: words 1-2, 4, 9 and the data, no
		 * return value */
		static uint32_t cp[10];
		memset(cp, 0, sizeof cp);
		memcpy(cp, arg[1], alen[1] < sizeof cp ? alen[1] : sizeof cp);
		uint32_t want = cp[0], done = 0, n = 0;
		int32_t err = 0;
		int fd = -1;
		if (!(want & 1) || !(want & 0x10)) {
			err = FS_GENERAL_FAILURE;
		} else if ((d = map_path(arg[0], alen[0], path, sizeof path)) < 0) {
			err = d;
		} else {
			uint32_t f = cp[3];
			int fl = (f & FS_READ_ONLY) ? O_RDONLY : O_RDWR;
			if (f & FS_CREATE)
				fl = O_RDWR | O_CREAT;
			fd = open(path, fl | O_CLOEXEC, 0660);
			if (fd < 0)
				err = fs_err(errno);
			else
				done = 1;
		}
		if (fd >= 0 && (want & 2)) {
			if (fstat(fd, &st))
				err = fs_err(errno);
			else
				cp[4] = (uint32_t)st.st_size, done |= 2;
		}
		if (fd >= 0 && !err && (want & 4)) {
			if (lseek(fd, (int32_t)cp[5], (int)cp[6]) < 0)
				err = fs_err(errno);
			else
				done |= 4;
		}
		if (fd >= 0 && !err && (want & 8)) {
			n = cp[8] > sizeof data - 64 ? sizeof data - 64 : cp[8];
			ssize_t r = read(fd, data, n);
			if (r < 0)
				err = fs_err(errno), n = 0;
			else
				n = (uint32_t)r, done |= 8;
		}
		if (fd >= 0) {
			close(fd);
			if (!err)
				done |= 0x10;
		}
		cp[1] = done;
		cp[2] = (uint32_t)err;
		cp[9] = n;
		if (verbose)
			say("fs: cmpt read %s want 0x%x off %u len %u → done 0x%x err %d, %u bytes",
			    path, want, cp[5], cp[8], done, err, n);
		o.n = 0;
		put(&o, &cp[1], 8);
		put(&o, &cp[4], 4);
		put(&o, &cp[9], 4);
		put(&o, data, n);
		r0 = err;
		break;
	}
	case 0x1015:		/* LockFAT */
	case 0x1019:		/* ClearDisk */
	case 0x101c:		/* SetDiskFlag: Android's answers 0 */
		break;
	case 0x1016:		/* UnlockAll */
		r0 = 1;
		break;
	default:
		say("fs: op 0x%x (%u arguments) not supported", op, argc);
		for (uint32_t i = 0; i < argc && i < MAX_ARGS; i++) {
			char cs[256] = "";
			if (alen[i] > 4 && arg[i][1] == 0)
				wcs_to_cs(arg[i], alen[i], cs, sizeof cs);
			say("  arg %u: %u bytes, 0x%x %s", i, alen[i], A32(i), cs);
		}
		r0 = FS_UNSUPPORTED_DRIVER_FUNCTION;
		break;
	}
	if (verbose && op != 0x1001 && op != 0x1011 && op != 0x1012)
		say("fs: op 0x%x → %d", op, r0);
	static int delay_ms = -1;
	if (delay_ms < 0)
		delay_ms = getenv("A13_FS_DELAY_MS") ? atoi(getenv("A13_FS_DELAY_MS")) : 0;
	if (delay_ms)
		usleep(delay_ms * 1000);
	send_answer(req, op, &o);
}

/* ---- the CCB control ---- */

/*
 * The modem's buffer manager (ccci_shm_bm) finds the size of each CCB
 * buffer in a 4 KiB control region of shared memory (RAW_CCB_CTRL), which
 * the AP fills before the modem starts: for buffer i, at i * 64, a DL and
 * an UL slot of 32 bytes, 0xddbbccaa, 4 zero words, the page size, the
 * buffer size, 0xeeff0011. As Android's ccci_lib does it, from the
 * kernel's table of CCB buffers; each user's first buffer is at the
 * ctrl_offset the kernel gives it. The kernel never clears this region,
 * not even at the first boot: the modem started for as long as what
 * Android had written there stayed in RAM, and asserted in ccci_shm_bm
 * (some 3 s after HS1, never sending HS2) once it was gone. Our mainline
 * driver fills the region itself at CCCI_IOC_DO_START_MD; this is kept
 * for Samsung's kernel.
 */
static void ccb_ctrl_setup(void)
{
	int fd = open("/dev/ccci_ccb_ctrl", O_RDWR | O_CLOEXEC);
	if (fd < 0) {
		say("/dev/ccci_ccb_ctrl: %s", strerror(errno));
		return;
	}
	unsigned int n = 0;
	struct ccb_ctrl_info ci = { 0 };
	if (ioctl(fd, CCCI_IOC_GET_CCB_CONFIG_LENGTH, &n) < 0 ||
	    ioctl(fd, CCCI_IOC_CCB_CTRL_INFO, &ci) < 0 || !ci.ctrl_length) {
		say("ccb: %s", strerror(errno));
		close(fd);
		return;
	}
	volatile uint32_t *m = mmap(NULL, ci.ctrl_length, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
	if (m == MAP_FAILED) {
		say("ccb: mmap: %s", strerror(errno));
		close(fd);
		return;
	}
	uint32_t user = (uint32_t)-1, slot = 0, done = 0;
	for (unsigned int i = 0; i < n; i++) {
		struct ccb_config c = { .user_id = i };
		if (ioctl(fd, CCCI_IOC_GET_CCB_CONFIG, &c) < 0)
			break;
		if (c.user_id != user) {
			/* CCB_CTRL_INFO counts users from the first, DHL (1), as 0 */
			struct ccb_ctrl_info u = { .user_id = c.user_id - 1 };
			if (ioctl(fd, CCCI_IOC_CCB_CTRL_INFO, &u) < 0)
				break;
			user = c.user_id, slot = u.ctrl_offset;
		}
		if ((slot + 1) * 64 > ci.ctrl_length)
			break;
		const uint32_t sz[2][2] = { { c.dl_page, c.dl_buff }, { c.ul_page, c.ul_buff } };
		for (int d = 0; d < 2; d++) {
			volatile uint32_t *s = m + slot * 16 + d * 8;
			s[0] = 0xddbbccaa;
			s[1] = s[2] = s[3] = s[4] = 0;
			s[5] = sz[d][0];
			s[6] = sz[d][1];
			s[7] = 0xeeff0011;
		}
		slot++, done++;
	}
	munmap((void *)m, ci.ctrl_length);
	close(fd);
	say("ccb: %u of %u buffers set in the control region", done, n);
}

/* ---- time ---- */

static int tz_minutes_west(void)
{
	time_t t = time(NULL);
	struct tm tm;
	localtime_r(&t, &tm);
	return (int)(-tm.tm_gmtoff / 60);
}

/* CLOCK_REALTIME - CLOCK_BOOTTIME, s: a suspend adds its time to both */
static double clock_offset(void)
{
	struct timespec r, b;
	clock_gettime(CLOCK_REALTIME, &r);
	clock_gettime(CLOCK_BOOTTIME, &b);
	return (double)(r.tv_sec - b.tv_sec) + (r.tv_nsec - b.tv_nsec) / 1e9;
}

static double clock_offset_armed;	/* at the last clock_watch() */

/* a timer that fires when the realtime clock is set (and at each resume) */
static int clock_watch(void)
{
	clock_offset_armed = clock_offset();
	int fd = timerfd_create(CLOCK_REALTIME, TFD_NONBLOCK | TFD_CLOEXEC);
	struct itimerspec it = { .it_value = { .tv_sec = 0x7fffffff } };
	if (fd >= 0 && timerfd_settime(fd, TFD_TIMER_ABSTIME | TFD_TIMER_CANCEL_ON_SET, &it, NULL) < 0) {
		close(fd);
		fd = -1;
	}
	return fd;
}

/* ---- the loop ---- */

static uint8_t slot[SLOTS][MSG_MAX];
static size_t slot_len[SLOTS];

int main(int argc, char **argv)
{
	int c, nw = 0;
	const char *wname[16];
	while ((c = getopt(argc, argv, "r:vw:")) != -1) {
		if (c == 'w' && nw < 16)
			wname[nw++] = optarg;
		else if (c == 'r')
			root = optarg;
		else if (c == 'v')
			verbose = 1;
		else {
			say("usage: a13-mdinit [-r ROOT] [-v] [-w PORT]...");
			return 2;
		}
	}
	prctl(PR_SET_NAME, "ccci_mdinit");
	setvbuf(stderr, NULL, _IOLBF, 0);

	FILE *pf = fopen("/sys/kernel/ccci/md1_postfix", "r");
	if (pf) {
		if (fgets(dsp_postfix, sizeof dsp_postfix, pf))
			dsp_postfix[strcspn(dsp_postfix, "\n")] = 0;
		fclose(pf);
	}

	fs_fd = open("/dev/ccci_fs", O_RDWR | O_CLOEXEC);
	if (fs_fd < 0) {
		say("/dev/ccci_fs: %s", strerror(errno));
		return 1;
	}
	struct pollfd pf_[19] = { { fs_fd, POLLIN, 0 } };
	for (int i = 0; i < nw; i++) {
		char dev[64];
		snprintf(dev, sizeof dev, "/dev/%s", wname[i]);
		pf_[1 + i].fd = open(dev, O_RDWR | O_NONBLOCK | O_CLOEXEC);
		pf_[1 + i].events = POLLIN;
		if (pf_[1 + i].fd < 0)
			say("%s: %s", dev, strerror(errno));
	}
	ccb_ctrl_setup();
	unsigned int boot[16] = { 0 };
	boot[2] = (unsigned int)-1;	/* debug dump flag: keep */
	if (ioctl(fs_fd, CCCI_IOC_SET_BOOT_DATA, boot) < 0)
		say("set boot data: %s", strerror(errno));
	if (ioctl(fs_fd, CCCI_IOC_DO_START_MD, 0) < 0) {
		say("start modem: %s", strerror(errno));
		return 1;
	}
	say("modem started; drives in %s, DSP postfix %s", root, dsp_postfix);

	int ipc = open("/dev/ccci_ipc_5", O_RDWR | O_NONBLOCK | O_CLOEXEC);
	if (ipc < 0)
		say("/dev/ccci_ipc_5: %s", strerror(errno));
	else if (ioctl(ipc, CCCI_IPC_UPDATE_TIMEZONE, tz_minutes_west()) < 0)
		say("time zone: %s", strerror(errno));
	int clk = clock_watch();
	struct pollfd *tp = &pf_[1 + nw];
	tp[0] = (struct pollfd){ clk, POLLIN, 0 };
	tp[1] = (struct pollfd){ ipc, POLLIN, 0 };

	static uint8_t pkt[MSG_MAX];
	for (;;) {
		if (poll(pf_, 3 + nw, -1) < 0 && errno != EINTR) {
			say("poll: %s", strerror(errno));
			return 1;
		}
		for (int i = 0; i < nw; i++) {
			if (pf_[1 + i].fd < 0 || !(pf_[1 + i].revents & (POLLIN | POLLERR | POLLHUP)))
				continue;
			ssize_t k = read(pf_[1 + i].fd, pkt, sizeof pkt);
			if (k <= 0) {
				if (k < 0 && errno != EAGAIN)
					say("%s: read: %s", wname[i], strerror(errno));
				if (k == 0 || (pf_[1 + i].revents & (POLLERR | POLLHUP)))
					pf_[1 + i].events = 0;
				continue;
			}
			char hex[3 * 48 + 1] = "";
			for (int b = 0; b < k && b < 48; b++)
				sprintf(hex + 3 * b, " %02x", pkt[b]);
			say("%s: %zd bytes:%s", wname[i], k, hex);
		}
		if (clk >= 0 && (tp[0].revents & POLLIN)) {
			uint64_t x;
			double moved = clock_offset() - clock_offset_armed;
			if (read(clk, &x, sizeof x) < 0 && errno == ECANCELED &&
			    (moved >= 1.0 || moved <= -1.0)) {
				int tz = tz_minutes_west();
				if (ipc >= 0 && ioctl(ipc, CCCI_IPC_UPDATE_TIME, tz) < 0)
					say("update time: %s", strerror(errno));
				else
					say("clock set: the time sent to the modem (zone %d)", tz);
			}
			close(clk);
			tp[0].fd = clk = clock_watch();
		}
		if (ipc >= 0 && (tp[1].revents & POLLIN)) {
			ssize_t k = read(ipc, pkt, sizeof pkt);
			if (k > 0)
				say("ccci_ipc_5: %zd bytes from the modem", k);
		}
		if (!(pf_[0].revents & POLLIN))
			continue;
		ssize_t n = read(fs_fd, pkt, sizeof pkt);
		if (n < 0) {
			if (errno == EINTR)
				continue;
			say("read: %s", strerror(errno));
			return 1;
		}
		if (n < HDR + 4)
			continue;
		struct ccci_header *h = (struct ccci_header *)pkt;
		uint32_t len = h->data[1], s = h->reserved;
		int more = h->data[0] & 0x80000000u;
		if (len > (uint32_t)n || len < HDR + 4 || s >= SLOTS) {
			say("fs: bad packet: %zd bytes, length %u, slot %u", n, len, s);
			continue;
		}
		if (!slot_len[s]) {
			memcpy(slot[s], pkt, len);
			((struct ccci_header *)slot[s])->data[0] &= ~0xc0000000u;
			slot_len[s] = len;
		} else if (slot_len[s] + len - (HDR + 4) <= MSG_MAX) {
			memcpy(slot[s] + slot_len[s], pkt + HDR + 4, len - (HDR + 4));
			slot_len[s] += len - (HDR + 4);
		} else {
			say("fs: message too long in slot %u", s);
			slot_len[s] = 0;
			continue;
		}
		if (!more) {
			handle_msg(slot[s], slot_len[s]);
			slot_len[s] = 0;
		}
	}
}

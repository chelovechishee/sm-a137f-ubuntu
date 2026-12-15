// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * a13-ril unit test on a PC: a13-ril.c is included, its modem ports are
 * pipes, a13-mm is one end of a socketpair, a13-speechd and
 * systemd-inhibit are stand-ins that log. Frames go in through ipc_data()
 * and on_frame(), commands through client_line(); what comes back (frames
 * and lines) is checked.
 *
 * Run: tools/test-a13-ril/run.sh. By hand (in a fresh directory, run from it):
 *   gcc -O1 -g -Wall -Wextra -Wno-unused-result -DRUN_DIR=\"run\" -DSMS_DIR=\"sms\"
 *       -DETC_DIR=\"etc\" -DSYS_DIR=\"sys\" -DDEV_DIR=\"dev\" -I TOOLS -o test-ril test-ril.c
 *   ./test-ril FAKE_SPEECHD 2>ril.log
 */
#define main ril_main
#include "a13-ril.c"
#undef main

static int checks, fails;
#define CHECK(c, ...)                                                    \
	do {                                                             \
		checks++;                                                \
		if (!(c)) {                                              \
			fails++;                                         \
			printf("FAIL %s:%d: ", __func__, __LINE__);      \
			printf(__VA_ARGS__);                             \
			printf("\n");                                    \
		}                                                        \
	} while (0)

static int frd[2];		/* read ends of the ports' pipes */
static int cli = -1;		/* "a13-mm"'s end */

static void hexs(const uint8_t *d, int n, char *out)
{
	out[0] = 0;
	for (int i = 0; i < n; i++)
		sprintf(out + 2 * i, "%02x", d[i]);
}

static int unhex(const char *h, uint8_t *out)
{
	int n = 0;
	for (; h[0] && h[1]; h += 2) {
		if (*h == ' ') {
			h--;
			continue;
		}
		unsigned x;
		sscanf(h, "%2x", &x);
		out[n++] = x;
	}
	return n;
}

static void tohex(const char *s, char *out)
{
	out[0] = 0;
	if (!*s) {
		strcpy(out, "-");
		return;
	}
	for (int i = 0; s[i]; i++)
		sprintf(out + 2 * i, "%02x", (uint8_t)s[i]);
}

/* ---- the modem's side ---- */

struct fr {
	uint8_t g, i, t;
	uint8_t d[600];
	int n;
};

/* the next frame a13-ril wrote to port p; 0 if none */
static int take(int p, struct fr *f)
{
	uint8_t h[7];
	int r = read(frd[p], h, 7);
	if (r != 7)
		return 0;
	int len = h[0] | h[1] << 8;
	f->g = h[4];
	f->i = h[5];
	f->t = h[6];
	f->n = len - 7;
	if (f->n > 0 && read(frd[p], f->d, f->n) != f->n)
		return 0;
	return 1;
}

static void drain_frames(void)
{
	struct fr f;
	for (int p = 0; p < 2; p++)
		while (take(p, &f))
			;
}

/* expect a frame G:I:T on port p, its data hex (NULL: any); returns it */
static struct fr last;
static int expect_frame(int line, int p, int g, int i, int t, const char *hexdata)
{
	if (!take(p, &last)) {
		checks++;
		fails++;
		printf("FAIL line %d: no frame %02x%02x type %d on ipc%d\n", line, g, i, t, p);
		return 0;
	}
	char h[1300];
	hexs(last.d, last.n, h);
	checks++;
	if (last.g != g || last.i != i || last.t != t || (hexdata && strcmp(h, hexdata))) {
		fails++;
		printf("FAIL line %d: frame %02x%02x type %d data %s, expected %02x%02x type %d data %s\n", line,
		       last.g, last.i, last.t, h, g, i, t, hexdata ? hexdata : "(any)");
		return 0;
	}
	return 1;
}
#define FRAME(p, g, i, t, h) expect_frame(__LINE__, p, g, i, t, h)

static void no_frame(int line, int p)
{
	struct fr f;
	checks++;
	if (take(p, &f)) {
		fails++;
		char h[1300];
		hexs(f.d, f.n, h);
		printf("FAIL line %d: unexpected frame %02x%02x type %d %s on ipc%d\n", line, f.g, f.i, f.t, h, p);
	}
}
#define NOFRAME(p) no_frame(__LINE__, p)

/* a frame from the modem */
static void feed(int p, int g, int i, int t, const uint8_t *d, int n)
{
	uint8_t f[700];
	f[0] = (7 + n) & 0xff;
	f[1] = (7 + n) >> 8;
	f[2] = 0x55;
	f[3] = 0xff;
	f[4] = g;
	f[5] = i;
	f[6] = t;
	memcpy(f + 7, d, n);
	ipc_data(p, f, 7 + n);
}

static void feedh(int p, int g, int i, int t, const char *hexdata)
{
	uint8_t d[600];
	int n = unhex(hexdata, d);
	feed(p, g, i, t, d, n);
}

/* ---- a13-mm's side: lines ---- */

static char lbuf[200000];
static size_t llen;

static char *next_line(void)
{
	static char line[100000];
	for (;;) {
		char *nl = memchr(lbuf, '\n', llen);
		if (nl) {
			size_t n = nl - lbuf;
			memcpy(line, lbuf, n);
			line[n] = 0;
			memmove(lbuf, nl + 1, llen - n - 1);
			llen -= n + 1;
			return line;
		}
		ssize_t r = recv(cli, lbuf + llen, sizeof lbuf - llen, MSG_DONTWAIT);
		if (r <= 0)
			return NULL;
		llen += r;
	}
}

static void drain_lines(void)
{
	while (next_line())
		;
}

static void expect_line(int line, const char *want)
{
	char *l = next_line();
	checks++;
	if (!l || strcmp(l, want)) {
		fails++;
		printf("FAIL line %d: line '%s', expected '%s'\n", line, l ? l : "(none)", want);
	}
}
#define LINE(w) expect_line(__LINE__, w)

/* the next line starting with a prefix, skipping others; returns it or NULL */
static char *find_line(const char *prefix)
{
	char *l;
	while ((l = next_line()))
		if (!strncmp(l, prefix, strlen(prefix)))
			return l;
	return NULL;
}

static void no_line(int line)
{
	char *l = next_line();
	checks++;
	if (l) {
		fails++;
		printf("FAIL line %d: unexpected line '%s'\n", line, l);
	}
}
#define NOLINE() no_line(__LINE__)

static void cmd(const char *c)
{
	char b[100000];
	snprintf(b, sizeof b, "%s", c);
	client_line(b);
}

static void cmdf(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void cmdf(const char *fmt, ...)
{
	char b[100000];
	va_list a;
	va_start(a, fmt);
	vsnprintf(b, sizeof b, fmt, a);
	va_end(a);
	client_line(b);
}

static char *slurp(const char *path)
{
	static char b[8192];
	int fd = open(path, O_RDONLY);
	int n = fd >= 0 ? read(fd, b, sizeof b - 1) : 0;
	if (fd >= 0)
		close(fd);
	b[n > 0 ? n : 0] = 0;
	return b;
}

static void msleep(int ms) { usleep(ms * 1000); }

/* ---- SMS helpers ---- */

/* an SMS-SUBMIT TPDU as an SMS-DELIVER from the same address, with a fixed time stamp */
static const uint8_t scts[7] = { 0x62, 0x11, 0x62, 0x91, 0x02, 0x00, 0x69 };	/* 2026-11-26 19:20:00 -04:00 */
#define SCTS_ISO "2026-11-26T19:20:00-04:00"

static int submit_to_deliver(const uint8_t *s, int sl, uint8_t *d)
{
	int o = 0, i = 2;
	d[o++] = 0x04 | (s[0] & 0x40);
	int nd = s[i];
	memcpy(d + o, s + i, 2 + (nd + 1) / 2);
	o += 2 + (nd + 1) / 2;
	i += 2 + (nd + 1) / 2;
	d[o++] = s[i++];	/* PID */
	d[o++] = s[i++];	/* DCS */
	i++;			/* VP */
	memcpy(d + o, scts, 7);
	o += 7;
	memcpy(d + o, s + i, sl - i);
	return o + sl - i;
}

/* an SMS_INCOMING_MSG frame for a DELIVER TPDU */
static void feed_sms(int tpid, const uint8_t *tpdu, int tl)
{
	uint8_t d[400];
	static const uint8_t smsc[] = { 0x07, 0x91, 0x21, 0x43, 0x65, 0x87, 0x09, 0xf1 };
	int o = 0;
	d[o++] = 2;
	d[o++] = 0;
	d[o++] = 0;
	d[o++] = 0;
	d[o++] = tpid;
	d[o++] = sizeof smsc + tl;
	memcpy(d + o, smsc, sizeof smsc);
	o += sizeof smsc;
	memcpy(d + o, tpdu, tl);
	o += tl;
	feed(0, 0x04, 0x02, 0x03, d, o);
}

static int file_exists(const char *p)
{
	struct stat st;
	return stat(p, &st) == 0;
}

static int count_pdus(void)
{
	DIR *d = opendir("sms");
	int n = 0;
	struct dirent *e;
	if (!d)
		return -1;
	while ((e = readdir(d)))
		if (strstr(e->d_name, ".pdu"))
			n++;
	closedir(d);
	return n;
}

/* ---- the tests ---- */

static void t_encode_hello(void)
{
	struct outmsg m = { 0 };
	int n = sms_encode(&m, "+12345", "Hello");
	char h[400];
	CHECK(n == 1, "parts %d", n);
	hexs(m.tpdu[0], m.tlen[0], h);
	CHECK(!strcmp(h, "110005912143f50000aa05c8329bfd06"), "tpdu %s", h);
	/* a national number, odd digits, '*' and '#' */
	memset(&m, 0, sizeof m);
	sms_encode(&m, "*100#", "a");
	hexs(m.tpdu[0], m.tlen[0], h);
	CHECK(!strncmp(h, "110005811a00fb", 14), "tpdu %s", h);
}

/* encode, turn each part into a DELIVER, decode, compare */
static void roundtrip(int line, const char *num, const char *text, int want_parts, int want_dcs)
{
	struct outmsg m = { 0 };
	int n = sms_encode(&m, num, text);
	checks++;
	if (n != want_parts) {
		fails++;
		printf("FAIL line %d: %d parts, expected %d\n", line, n, want_parts);
		return;
	}
	if (n < 0)
		return;
	char *all = calloc(1, 8 * 700);
	int ref = -1, ok = 1;
	for (int k = 0; k < n; k++) {
		uint8_t dv[200];
		struct deliver d;
		int dl = submit_to_deliver(m.tpdu[k], m.tlen[k], dv);
		int dcs = m.tpdu[k][4 + (m.tpdu[k][2] + 1) / 2 + 1];
		if (dcs != want_dcs) {
			printf("FAIL line %d: part %d DCS %#x, expected %#x\n", line, k + 1, dcs, want_dcs);
			ok = 0;
		}
		/* what the network allows: 140 octets of user data */
		int udl_pos = 4 + (m.tpdu[k][2] + 1) / 2 + 3;
		int ud_octets = m.tlen[k] - udl_pos - 1;
		if (ud_octets > 140) {
			printf("FAIL line %d: part %d has %d octets of user data\n", line, k + 1, ud_octets);
			ok = 0;
		}
		if (sms_decode(dv, dl, &d) < 0) {
			printf("FAIL line %d: part %d does not decode\n", line, k + 1);
			ok = 0;
			continue;
		}
		if (strcmp(d.from, num) || strcmp(d.ts, SCTS_ISO)) {
			printf("FAIL line %d: part %d from %s ts %s\n", line, k + 1, d.from, d.ts);
			ok = 0;
		}
		if (n > 1) {
			if (ref < 0)
				ref = d.ref;
			if (d.total != n || d.seq != k + 1 || d.ref != ref) {
				printf("FAIL line %d: part %d header ref %d total %d seq %d\n", line, k + 1, d.ref,
				       d.total, d.seq);
				ok = 0;
			}
		} else if (d.total) {
			printf("FAIL line %d: a single part with a header\n", line);
			ok = 0;
		}
		strcat(all, d.text);
		free(d.text);
	}
	if (strcmp(all, text)) {
		printf("FAIL line %d: text differs: got %zu bytes, expected %zu\n", line, strlen(all), strlen(text));
		ok = 0;
	}
	checks++;
	if (!ok)
		fails++;
	free(all);
}
#define RT(num, text, parts, dcs) roundtrip(__LINE__, num, text, parts, dcs)

static char *rep(const char *unit, int n)
{
	static char b[8][4000];
	static int w;
	char *o = b[w++ & 7];
	o[0] = 0;
	for (int i = 0; i < n; i++)
		strcat(o, unit);
	return o;
}

static void t_roundtrip(void)
{
	char t[4000];
	RT("+12345", "Hello", 1, 0x00);
	RT("12345", "a@b $ _ {[~]} \\ | ^ \xe2\x82\xac", 1, 0x00);
	RT("+12345", "\xd0\x9f\xd1\x80\xd0\xb8\xd0\xb2\xd0\xb5\xd1\x82, \xd0\xbc\xd0\xb8\xd1\x80! \xf0\x9f\x98\x80", 1,
	   0x08);	/* "Привет, мир! 😀" */
	RT("+12345", rep("a", 160), 1, 0x00);
	RT("+12345", rep("a", 161), 2, 0x00);
	RT("+12345", rep("a", 459), 3, 0x00);
	RT("+12345", rep("a", 460), 4, 0x00);
	RT("+12345", rep("\xe2\x82\xac", 80), 1, 0x00);	/* 80 euro signs: 160 septets */
	RT("+12345", rep("\xe2\x82\xac", 81), 2, 0x00);
	snprintf(t, sizeof t, "%s%s", rep("a", 152), rep("\xe2\x82\xac", 5));	/* an escape at the boundary */
	RT("+12345", t, 2, 0x00);
	RT("+12345", rep("\xd0\x96", 70), 1, 0x08);	/* Ж */
	RT("+12345", rep("\xd0\x96", 71), 2, 0x08);
	RT("+12345", rep("\xd0\x96", 200), 3, 0x08);
	RT("+12345", rep("\xd0\x96", 201), 3, 0x08);
	RT("+12345", rep("\xd0\x96", 202), 4, 0x08);
	snprintf(t, sizeof t, "%s\xf0\x9f\x98\x80%s", rep("\xd0\x96", 66), rep("\xd0\x96", 10));	/* an emoji at the boundary */
	RT("+12345", t, 2, 0x08);
	RT("+12345", rep("a", 8 * 153), 8, 0x00);
	RT("+12345", rep("a", 8 * 153 + 1), -1, 0x00);
	RT("+12345", "", 1, 0x00);
	RT("+12345", "line\nbreak\r\n", 1, 0x00);
	/* the emoji's surrogate pair is never split */
	struct outmsg m = { 0 };
	sms_encode(&m, "+1", t);
	int ud = 4 + 1 + 3 + 1;
	CHECK(m.tpdu[0][ud - 1] == 6 + 66 * 2, "part 1 UDL %d", m.tpdu[0][ud - 1]);
}

static void t_decode_alnum(void)
{
	/* a sender name ("Test" in 7-bit, 7 semi-octets) and 7-bit text */
	uint8_t d[] = { 0x04, 0x07, 0xd0, 0xd4, 0xf2, 0x9c, 0x0e, 0x00, 0x00, 0x62, 0x11, 0x62, 0x91, 0x02,
			0x00, 0x21, 0x02, 0xe8, 0x34 };
	struct deliver dv;
	CHECK(sms_decode(d, sizeof d, &dv) == 0, "decode");
	CHECK(!strcmp(dv.from, "Test"), "from '%s'", dv.from);
	CHECK(!strcmp(dv.text, "hi"), "text '%s'", dv.text);
	free(dv.text);
	/* truncated TPDUs never crash */
	for (int l = 0; l < (int)sizeof d; l++) {
		if (sms_decode(d, l, &dv) == 0)
			free(dv.text);
	}
	/* not a DELIVER */
	uint8_t sr[] = { 0x02, 0x00 };
	CHECK(sms_decode(sr, 2, &dv) < 0, "status report decoded");
}

static void t_sms_in_single(void)
{
	struct outmsg m = { 0 };
	uint8_t dv[200];
	char want[600], nh[64], th[400];
	sms_encode(&m, "+12345", "Hello");
	int dl = submit_to_deliver(m.tpdu[0], m.tlen[0], dv);
	unsigned key = next_key;
	feed_sms(0x21, dv, dl);
	FRAME(0, 0x04, 0x06, 0x01, "0200002100");
	char path[64];
	snprintf(path, sizeof path, "sms/%u.pdu", key);
	CHECK(file_exists(path), "%s missing", path);
	struct stat st;
	stat(path, &st);
	CHECK((st.st_mode & 0777) == 0600, "mode %o", st.st_mode & 0777);
	CHECK(st.st_size == 8 + dl, "size %ld", (long)st.st_size);
	tohex("+12345", nh);
	tohex("Hello", th);
	snprintf(want, sizeof want, "sms %u " SCTS_ISO " %s %s", key, nh, th);
	LINE(want);
	NOLINE();
	/* the app takes it */
	cmdf("delete %u", key);
	CHECK(!file_exists(path), "%s still there", path);
	CHECK(nparts == 0, "nparts %d", nparts);
	/* not an SMS-DELIVER (a status report): acknowledged, not kept */
	uint8_t srep[] = { 0x02, 0x00, 0x05, 0x91, 0x21, 0x43, 0xf5 };
	int before = count_pdus();
	feed_sms(0x22, srep, sizeof srep);
	FRAME(0, 0x04, 0x06, 0x01, "0200002200");
	CHECK(count_pdus() == before, "a status report was kept");
	NOLINE();
	/* a short frame */
	feedh(0, 0x04, 0x02, 0x03, "0200");
	NOFRAME(0);
}

static void t_sms_in_concat(void)
{
	struct outmsg m = { 0 };
	char *text = rep("\xd0\x96", 200);
	int n = sms_encode(&m, "+12345", text);
	CHECK(n == 3, "parts %d", n);
	uint8_t dv[3][200];
	int dl[3];
	for (int k = 0; k < 3; k++)
		dl[k] = submit_to_deliver(m.tpdu[k], m.tlen[k], dv[k]);
	unsigned k0 = next_key;
	feed_sms(0x31, dv[2], dl[2]);
	FRAME(0, 0x04, 0x06, 0x01, "0200003100");
	NOLINE();
	/* another sender's message in between */
	struct outmsg m2 = { 0 };
	uint8_t d2[200];
	sms_encode(&m2, "+999", "x");
	int l2 = submit_to_deliver(m2.tpdu[0], m2.tlen[0], d2);
	feed_sms(0x32, d2, l2);
	FRAME(0, 0x04, 0x06, 0x01, "0200003200");
	char *l = find_line("sms ");
	CHECK(l && !strcmp(l + strlen(l) - 3, " 78"), "other message: %s", l ? l : "(none)");	/* "x" */
	feed_sms(0x33, dv[0], dl[0]);
	FRAME(0, 0x04, 0x06, 0x01, "0200003300");
	NOLINE();
	feed_sms(0x34, dv[1], dl[1]);
	FRAME(0, 0x04, 0x06, 0x01, "0200003400");
	char want[2000], nh[64], th[1300];
	tohex("+12345", nh);
	tohex(text, th);
	snprintf(want, sizeof want, "sms %u " SCTS_ISO " %s %s", k0, nh, th);
	LINE(want);
	NOLINE();
	CHECK(count_pdus() == 4, "pdus %d", count_pdus());
	/* the same part again (the network repeats): kept, the message not shown twice as new */
	cmdf("delete %u", k0);
	CHECK(count_pdus() == 1, "pdus after delete %d", count_pdus());
	cmdf("delete %u", k0 + 1);
	CHECK(count_pdus() == 0, "pdus after the second delete %d", count_pdus());
	CHECK(nparts == 0, "nparts %d", nparts);
	/* an incomplete message is shown after an hour, with what came */
	unsigned k1 = next_key;
	feed_sms(0x35, dv[0], dl[0]);
	drain_frames();
	NOLINE();
	parts[nparts - 1].when -= 3601;
	sms_tell(0);
	l = find_line("sms ");
	CHECK(l && (unsigned)atoi(l + 4) == k1, "incomplete message: %s", l ? "wrong key" : "(none)");
	cmdf("delete %u", k1);
	CHECK(count_pdus() == 0, "pdus %d", count_pdus());
}

static void t_sms_persist(void)
{
	struct outmsg m = { 0 };
	uint8_t dv[200];
	sms_encode(&m, "+12345", "\xd0\x9f\xd1\x80\xd0\xb8\xd0\xb2\xd0\xb5\xd1\x82");	/* Привет */
	int dl = submit_to_deliver(m.tpdu[0], m.tlen[0], dv);
	unsigned key = next_key;
	feed_sms(0x41, dv, dl);
	drain_frames();
	drain_lines();
	/* a13-ril starts again: the memory is gone, the files are not */
	while (nparts)
		part_drop(0);
	next_key = 1;
	sms_load();
	CHECK(nparts == 1, "loaded %d", nparts);
	CHECK(next_key == key + 1, "next key %u, expected %u", next_key, key + 1);
	/* a13-mm connects: everything */
	cmd("sync");
	LINE("hello 1");
	char *l = find_line("sms ");
	char th[200];
	tohex("\xd0\x9f\xd1\x80\xd0\xb8\xd0\xb2\xd0\xb5\xd1\x82", th);
	CHECK(l && strstr(l, th), "sync: %s", l ? "wrong text" : "no sms line");
	/* a broken file is left alone, the others load */
	int fd = open("sms/77.pdu", O_WRONLY | O_CREAT, 0600);
	if (write(fd, "\x05\x01", 2)) {}
	close(fd);
	while (nparts)
		part_drop(0);
	sms_load();
	CHECK(nparts == 1, "loaded %d with a broken file", nparts);
	CHECK(next_key == 78, "next key %u", next_key);
	unlink("sms/77.pdu");
	cmdf("delete %u", key);
	CHECK(count_pdus() == 0, "pdus %d", count_pdus());
}

static void t_sms_full(void)
{
	struct outmsg m = { 0 };
	uint8_t dv[200];
	sms_encode(&m, "+12345", "Hello");
	int dl = submit_to_deliver(m.tpdu[0], m.tlen[0], dv);
	chmod("sms", 0500);
	feed_sms(0x51, dv, dl);
	chmod("sms", 0700);
	FRAME(0, 0x04, 0x06, 0x01, "0216805100");
	NOLINE();
	CHECK(count_pdus() == 0, "pdus %d", count_pdus());
	CHECK(!file_exists("sms/.1.tmp"), "temp file left");
}

static void t_sms_send(void)
{
	char nh[64], th[4000], h[600];
	tohex("+12345", nh);
	tohex("Hello", th);
	/* the SIM's centre (none known) */
	cmdf("send 9 %s %s", nh, th);
	FRAME(0, 0x04, 0x01, 0x01, "0202001100110005912143f50000aa05c8329bfd06");
	NOLINE();
	feedh(0, 0x04, 0x01, 0x02, "0200002100");
	LINE("sent 9 ok 33");
	/* the centre from the modem: used from now on */
	feedh(0, 0x04, 0x0a, 0x02, "07912143658709f1000000000000");
	CHECK(smsc_len == 8, "smsc_len %d", smsc_len);
	cmdf("send 10 %s %s", nh, th);
	FRAME(0, 0x04, 0x01, 0x01, "02020018" "07912143658709f1" "110005912143f50000aa05c8329bfd06");
	feedh(0, 0x04, 0x01, 0x02, "0200000700");
	LINE("sent 10 ok 7");
	/* long Cyrillic: three parts, one after another */
	tohex(rep("\xd0\x96", 150), th);
	cmdf("send 11 %s %s", nh, th);
	for (int k = 0; k < 3; k++) {
		if (!FRAME(0, 0x04, 0x01, 0x01, NULL))
			break;
		CHECK(last.d[1] == (k < 2 ? 1 : 2), "part %d more %d", k + 1, last.d[1]);
		CHECK(last.d[3] == last.n - 4, "part %d length %d of %d", k + 1, last.d[3], last.n);
		hexs(last.d + 4 + 8, 1, h);
		CHECK(last.d[12] == 0x51, "part %d first octet %s", k + 1, h);	/* SUBMIT|VPF|UDHI */
		NOFRAME(0);
		NOLINE();
		uint8_t r[5] = { 2, 0, 0, (uint8_t)(40 + k), 0 };
		feed(0, 0x04, 0x01, 0x02, r, 5);
	}
	LINE("sent 11 ok 42");
	/* the network refuses (RP cause 21) */
	tohex("Hello", th);
	cmdf("send 12 %s %s", nh, th);
	FRAME(0, 0x04, 0x01, 0x01, NULL);
	feedh(0, 0x04, 0x01, 0x02, "0215800000");
	LINE("sent 12 fail 32789");
	/* the modem refuses the frame */
	cmdf("send 13 %s %s", nh, th);
	FRAME(0, 0x04, 0x01, 0x01, NULL);
	feedh(0, 0x80, 0x01, 0x02, "040101" "0180");
	LINE("sent 13 fail 32769");
	/* queued: the second waits for the first */
	cmdf("send 14 %s %s", nh, th);
	cmdf("send 15 %s %s", nh, th);
	FRAME(0, 0x04, 0x01, 0x01, NULL);
	NOFRAME(0);
	feedh(0, 0x04, 0x01, 0x02, "0200000100");
	LINE("sent 14 ok 1");
	FRAME(0, 0x04, 0x01, 0x01, NULL);
	/* no answer at all in SMS_PART_MS: neither refused nor failed, taken as sent */
	CHECK(out_q[0]->deadline - now_ms() <= SMS_PART_MS && out_q[0]->deadline - now_ms() > SMS_PART_MS - 1000,
	      "part deadline %ld ms", out_q[0]->deadline - now_ms());
	out_q[0]->deadline = now_ms() - 1;
	timers(now_ms());
	LINE("sent 15 ok 0");
	/* the result as a NOTI (type 3), as the phone's modem may send it */
	cmdf("send 17 %s %s", nh, th);
	FRAME(0, 0x04, 0x01, 0x01, NULL);
	feedh(0, 0x04, 0x01, 0x03, "0200000500");
	LINE("sent 17 ok 5");
	/* ... or on the other port, an RP failure */
	cmdf("send 18 %s %s", nh, th);
	FRAME(0, 0x04, 0x01, 0x01, NULL);
	feedh(1, 0x04, 0x01, 0x02, "021b800000");
	LINE("sent 18 fail 32795");
	/* the modem took it (GEN_RESP 0x8000), the result never came: sent */
	cmdf("send 19 %s %s", nh, th);
	FRAME(0, 0x04, 0x01, 0x01, NULL);
	feedh(0, 0x80, 0x01, 0x02, "040101" "0080");
	NOLINE();
	CHECK(out_n && out_q[0]->taken, "the modem's GEN_RESP noted");
	out_q[0]->deadline = now_ms() - 1;
	timers(now_ms());
	LINE("sent 19 ok 0");
	/* two parts: the first taken by timeout, the second's result comes */
	tohex(rep("\xd0\x96", 100), th);
	cmdf("send 20 %s %s", nh, th);
	FRAME(0, 0x04, 0x01, 0x01, NULL);
	out_q[0]->deadline = now_ms() - 1;
	timers(now_ms());
	NOLINE();
	FRAME(0, 0x04, 0x01, 0x01, NULL);
	CHECK(last.d[1] == 2, "second part is the last: more %d", last.d[1]);
	feedh(0, 0x04, 0x01, 0x02, "0200000900");
	LINE("sent 20 ok 9");
	tohex("Hello", th);
	/* too long */
	tohex(rep("a", 8 * 153 + 1), th);
	char *big = malloc(strlen(th) + 100);
	sprintf(big, "send 16 %s %s", nh, th);
	cmd(big);
	free(big);
	LINE("sent 16 fail 0");
	NOFRAME(0);
	/* a late answer with nothing waiting: ignored */
	feedh(0, 0x04, 0x01, 0x02, "0200000100");
	NOLINE();
	smsc_len = 1;
	smsc_pdu[0] = 0;
}

static char *speech_log(void) { return slurp("speechd.log"); }

static int count_str(const char *s, const char *w)
{
	int n = 0;
	for (const char *p = s; (p = strstr(p, w)); p += strlen(w))
		n++;
	return n;
}

static void t_call_in(void)
{
	char want[200], nh[64];
	unlink("speechd.log");
	feedh(0, 0x02, 0x02, 0x03, "");
	FRAME(0, 0x02, 0x06, 0x02, "");
	CHECK(!strcmp(slurp("run/a13-ril.state"), "incoming\n"), "state %s", slurp("run/a13-ril.state"));
	NOLINE();
	/* the call list: one call, id 3, incoming, international */
	feedh(0, 0x02, 0x06, 0x02, "01" "0100" "03" "02" "05" "00" "06" "11" "313233343536" "0000");
	tohex("+123456", nh);
	snprintf(want, sizeof want, "call 3 in incoming 2 %s", nh);
	LINE(want);
	CHECK(in_call == 1, "in_call %d", in_call);
	/* answered */
	cmd("answer");
	FRAME(0, 0x02, 0x04, 0x01, "");
	msleep(100);
	CHECK(strstr(slurp("inhibit.log"), "--what=sleep:idle"), "no call inhibitor");
	CHECK(!strcmp(speech_log(), "start earpiece\n"), "speechd: %s", speech_log());
	feedh(0, 0x02, 0x05, 0x03, "0100" "03" "03");
	snprintf(want, sizeof want, "call 3 in active 3 %s", nh);
	LINE(want);
	CHECK(!strcmp(slurp("run/a13-ril.state"), "active\n"), "state");
	/* mute, the loudspeaker */
	cmd("mute 1");
	LINE("mute 1");
	msleep(100);
	CHECK(strstr(speech_log(), "USR1"), "no USR1: %s", speech_log());
	/* the loudspeaker: a13-speechd told on its stdin, never restarted (a
	 * SPH_OFF/SPH_ON mid-call left the call silent and it failed) */
	pid_t sp0 = speech;
	cmd("route speaker");
	LINE("route speaker");
	msleep(100);
	CHECK(strstr(speech_log(), "line speaker") && speech == sp0 && count_str(speech_log(), "start") == 1,
	      "speechd: %s", speech_log());
	cmd("mute 0");
	LINE("mute 0");
	msleep(100);
	CHECK(strstr(speech_log(), "USR2"), "no USR2: %s", speech_log());
	cmd("route earpiece");
	LINE("route earpiece");
	cmd("route speaker");
	LINE("route speaker");
	cmd("route earpiece");
	LINE("route earpiece");
	msleep(100);
	CHECK(count_str(speech_log(), "line earpiece") == 2 && count_str(speech_log(), "line speaker") == 2 &&
	      count_str(speech_log(), "start") == 1 && speech == sp0, "speechd: %s", speech_log());
	/* a13-speechd gone by itself mid-call: started again on the next move */
	kill(speech, SIGKILL);
	msleep(100);
	timers(now_ms());
	if (speech > 0 && waitpid(speech, NULL, WNOHANG) == speech) {
		speech = 0;
		close(speech_cmd);
		speech_cmd = -1;
	}
	cmd("route speaker");
	LINE("route speaker");
	msleep(100);
	CHECK(speech > 0 && strstr(speech_log(), "start speaker"), "speechd again: %s", speech_log());
	cmd("route earpiece");
	LINE("route earpiece");
	/* DTMF */
	cmd("dtmf 1#x");
	long t0 = now_ms();
	int got = 0;
	const char *want_d[] = { "0131", "0200", "0123", "0200" };
	while (got < 4 && now_ms() - t0 < 3000) {
		timers(now_ms());
		struct fr f;
		while (take(0, &f)) {
			char h[20];
			hexs(f.d, f.n, h);
			CHECK(f.g == 2 && f.i == 8 && f.t == 3 && got < 4 && !strcmp(h, want_d[got]),
			      "dtmf frame %d: %02x%02x type %d %s", got, f.g, f.i, f.t, h);
			got++;
		}
		msleep(10);
	}
	CHECK(got == 4, "dtmf frames %d", got);
	/* the other side hangs up */
	feedh(0, 0x02, 0x05, 0x03, "0100" "03" "04" "01" "10");
	snprintf(want, sizeof want, "call 3 in ended 4 %s", nh);
	LINE(want);
	NOLINE();
	CHECK(!in_call && speech == 0, "in_call %d speech %d", in_call, speech);
	CHECK(!strcmp(slurp("run/a13-ril.state"), "idle\n"), "state");
	/* DTMF after the call: nothing */
	cmd("dtmf 5");
	timers(now_ms());
	NOFRAME(0);

	/* a call whose number never comes, declined */
	feedh(0, 0x02, 0x02, 0x03, "");
	FRAME(0, 0x02, 0x06, 0x02, "");
	feedh(0, 0x02, 0x06, 0x02, "00");
	NOLINE();
	timers(now_ms() + 1100);
	LINE("call 0 in incoming 2 -");
	cmd("hangup");
	FRAME(0, 0x02, 0x03, 0x01, "");
	LINE("call 0 in ended 4 -");
	feedh(0, 0x02, 0x05, 0x03, "0100" "04" "04" "01" "10");
	NOLINE();
	CHECK(!in_call, "in_call");

	/* a national number, then CALL_INCOMING repeated */
	feedh(0, 0x02, 0x02, 0x03, "");
	FRAME(0, 0x02, 0x06, 0x02, "");
	feedh(0, 0x02, 0x02, 0x03, "");
	FRAME(0, 0x02, 0x06, 0x02, "");
	feedh(0, 0x02, 0x06, 0x02, "01" "0100" "05" "02" "05" "00" "04" "21" "30313233");
	tohex("0123", nh);
	snprintf(want, sizeof want, "call 5 in incoming 2 %s", nh);
	LINE(want);
	feedh(0, 0x02, 0x06, 0x02, "01" "0100" "05" "02" "05" "00" "04" "21" "30313233");
	NOLINE();
	/* answer is refused by... nothing; the caller gives up before */
	feedh(0, 0x02, 0x05, 0x03, "0100" "05" "04" "01" "10");
	snprintf(want, sizeof want, "call 5 in ended 4 %s", nh);
	LINE(want);
	/* a short call list never crashes */
	for (int n = 0; n < 9; n++)
		feedh(0, 0x02, 0x06, 0x02, "01" "0100" "05" "02" "05" "00" "40" "21");
	CHECK(!in_call, "in_call");
}

static void t_call_out(void)
{
	char nh[64], want[200];
	tohex("0123456", nh);
	cmdf("dial %s", nh);
	if (FRAME(0, 0x02, 0x01, 0x01, NULL)) {
		CHECK(last.n == 92, "length %d", last.n);
		char h[200];
		hexs(last.d, 12, h);
		CHECK(!strcmp(h, "000100072130313233343536"), "head %s", h);
		CHECK(last.d[91] == 0, "last byte %d", last.d[91]);
	}
	snprintf(want, sizeof want, "call 0 out dialing 1 %s", nh);
	LINE(want);
	msleep(50);
	CHECK(strstr(speech_log(), "start earpiece"), "no voice while dialling");
	feedh(0, 0x02, 0x05, 0x03, "0100" "02" "01");
	snprintf(want, sizeof want, "call 2 out dialing 1 %s", nh);
	LINE(want);
	feedh(0, 0x02, 0x05, 0x03, "0100" "02" "05");
	snprintf(want, sizeof want, "call 2 out alerting 1 %s", nh);
	LINE(want);
	feedh(0, 0x02, 0x05, 0x03, "0100" "02" "03");
	snprintf(want, sizeof want, "call 2 out active 1 %s", nh);
	LINE(want);
	/* a second dial while on a call: refused */
	cmdf("dial %s", nh);
	NOFRAME(0);
	NOLINE();
	cmd("hangup");
	FRAME(0, 0x02, 0x03, 0x01, "");
	snprintf(want, sizeof want, "call 2 out ended 4 %s", nh);
	LINE(want);
	feedh(0, 0x02, 0x05, 0x03, "0100" "02" "04" "01" "10");
	NOLINE();
	/* busy: the other side never answers */
	cmdf("dial %s", nh);
	FRAME(0, 0x02, 0x01, 0x01, NULL);
	find_line("call ");
	feedh(0, 0x02, 0x05, 0x03, "0100" "04" "05");
	find_line("call ");
	feedh(0, 0x02, 0x05, 0x03, "0100" "04" "04" "01" "11");
	snprintf(want, sizeof want, "call 4 out ended 5 %s", nh);
	LINE(want);
	/* the modem refuses the dial */
	cmdf("dial %s", nh);
	FRAME(0, 0x02, 0x01, 0x01, NULL);
	find_line("call ");
	feedh(0, 0x80, 0x01, 0x02, "020101" "0380");
	snprintf(want, sizeof want, "call 0 out ended 6 %s", nh);
	LINE(want);
	CHECK(!in_call && speech == 0, "in_call %d speech %d", in_call, speech);
	/* not a number */
	tohex("12a4", nh);
	cmdf("dial %s", nh);
	NOFRAME(0);
	NOLINE();
	/* '+', '*', '#' */
	tohex("+44*31#", nh);
	cmdf("dial %s", nh);
	if (FRAME(0, 0x02, 0x01, 0x01, NULL)) {
		CHECK(last.d[3] == 7 && last.d[4] == 0x11, "len %d type %#x", last.d[3], last.d[4]);
	}
	find_line("call ");
	cmd("hangup");
	drain_frames();
	drain_lines();
}

static void t_emergency(void)
{
	char nh[64], want[200];
	/* the modem's list: a test PLMN, 2 numbers */
	feedh(0, 0x02, 0x16, 0x03, "303031303130" "02" "0103313031" "02023033");
	LINE("mcc 001");
	LINE("ecc 112,911,101,03");
	/* the same list again: nothing new */
	feedh(0, 0x02, 0x16, 0x03, "303031303130" "02" "0103313031" "02023033");
	NOLINE();
	tohex("112", nh);
	cmdf("dial %s", nh);
	if (FRAME(0, 0x02, 0x01, 0x01, NULL)) {
		char h[40];
		hexs(last.d, 8, h);
		CHECK(!strcmp(h, "0007000321313132"), "112: %s", h);
		CHECK(last.d[91] == 0, "112 category %d", last.d[91]);
	}
	cmd("hangup");
	drain_frames();
	drain_lines();
	tohex("101", nh);
	cmdf("dial %s", nh);
	if (FRAME(0, 0x02, 0x01, 0x01, NULL)) {
		CHECK(last.d[1] == 0x07 && last.d[91] == 1, "101: type %02x category %d", last.d[1], last.d[91]);
	}
	cmd("hangup");
	drain_frames();
	drain_lines();
	tohex("1012", nh);
	cmdf("dial %s", nh);
	if (FRAME(0, 0x02, 0x01, 0x01, NULL))
		CHECK(last.d[1] == 0x01, "1012 is not an emergency number");
	cmd("hangup");
	drain_frames();
	drain_lines();

	/* airplane mode: an ordinary number fails at once */
	rf_blocked = 1;
	radio_apply();
	FRAME(0, 0x01, 0x07, 0x01, "0100");
	LINE("radio low");
	tohex("0123", nh);
	cmdf("dial %s", nh);
	NOFRAME(0);
	snprintf(want, sizeof want, "call 0 out ended 6 %s", nh);
	LINE(want);
	/* 112 in airplane mode: the radio first, the dial once camped */
	tohex("112", nh);
	cmdf("dial %s", nh);
	FRAME(0, 0x01, 0x07, 0x01, "0202");
	LINE("radio on");
	snprintf(want, sizeof want, "call 0 out dialing 1 %s", nh);
	LINE(want);
	NOFRAME(0);
	timers(now_ms());
	NOFRAME(0);
	feedh(0, 0x08, 0x05, 0x03, "21" "02" "04");	/* LTE, CS, denied: emergency only */
	LINE("reg denied lte");
	timers(now_ms() + 600);
	if (FRAME(0, 0x02, 0x01, 0x01, NULL))
		CHECK(last.d[1] == 0x07 && last.d[3] == 3, "the emergency dial: %02x %d", last.d[1], last.d[3]);
	LINE(want);
	/* a rfkill change during the emergency call does not cut the radio */
	feedh(0, 0x02, 0x05, 0x03, "0100" "06" "03");
	find_line("call 6 out active");
	feedh(0, 0x02, 0x05, 0x03, "0100" "06" "04" "01" "10");
	find_line("call 6 out ended");
	FRAME(0, 0x01, 0x07, 0x01, "0100");
	LINE("radio low");
	/* no camping: dialled after 10 s anyway */
	cmdf("dial %s", nh);
	FRAME(0, 0x01, 0x07, 0x01, "0202");
	drain_lines();
	/* the radio on: a13-ril asks for the state after 3 s (no camping yet) */
	timers(now_ms() + 5000);
	FRAME(0, 0x05, 0x01, 0x02, "");
	FRAME(0, 0x08, 0x05, 0x02, "ff02");
	FRAME(0, 0x07, 0x01, 0x02, "01");
	NOFRAME(0);
	timers(now_ms() + 10100);
	FRAME(0, 0x02, 0x01, 0x01, NULL);
	/* hung up before it connects: back to low power */
	cmd("hangup");
	FRAME(0, 0x02, 0x03, 0x01, "");
	FRAME(0, 0x01, 0x07, 0x01, "0100");
	/* hung up while waiting for the radio: no dial afterwards */
	cmdf("dial %s", nh);
	FRAME(0, 0x01, 0x07, 0x01, "0202");
	cmd("hangup");
	FRAME(0, 0x02, 0x03, 0x01, "");
	FRAME(0, 0x01, 0x07, 0x01, "0100");
	timers(now_ms() + 20000);
	NOFRAME(0);
	rf_blocked = 0;
	radio_apply();
	FRAME(0, 0x01, 0x07, 0x01, "0202");
	drain_lines();
	feedh(0, 0x08, 0x05, 0x03, "21" "02" "02");
	LINE("reg home lte");
}

static void t_misc(void)
{
	cmd("screen 0");
	FRAME(0, 0x0a, 0x0f, 0x05, "00");
	cmd("screen 1");
	FRAME(0, 0x0a, 0x0f, 0x05, "01");
	cmd("power low");
	FRAME(0, 0x01, 0x07, 0x01, "0100");
	LINE("radio low");
	LINE("radio low");
	cmd("power on");
	FRAME(0, 0x01, 0x07, 0x01, "0202");
	LINE("radio on");
	LINE("radio on");
	cmd("nonsense 1");
	NOLINE();
	NOFRAME(0);
	/* SIM, signal */
	feedh(0, 0x05, 0x01, 0x03, "80");
	LINE("sim absent");
	feedh(0, 0x05, 0x01, 0x03, "00");
	LINE("sim ready");
	feedh(0, 0x07, 0x06, 0x03, "5c");	/* -92 dBm */
	LINE("signal 50");
	feedh(0, 0x07, 0x06, 0x03, "5e");
	NOLINE();
	/* two frames in one read, then a broken one */
	uint8_t b[40] = { 8, 0, 1, 0xff, 0x05, 0x01, 0x03, 0x80, 8, 0, 2, 0xff, 0x05, 0x01, 0x03, 0x00, 30, 0 };
	ipc_data(0, b, 18);
	LINE("sim absent");
	LINE("sim ready");
	NOLINE();
	/* SIM 2's port: ignored for calls */
	feedh(1, 0x02, 0x02, 0x03, "");
	NOFRAME(0);
	NOFRAME(1);
	CHECK(!in_call, "SIM 2's call taken");
}

/*
 * a13-ril restarted while the modem is registered: no notice comes by
 * itself, so a13-ril asks (05:01, 08:05 CS, 07:01 GET) after the bring-up
 * and after the radio comes on, and takes the answers (RESP)
 */
static void t_state_query(void)
{
	drain_frames();
	drain_lines();
	snprintf(cur_sim, sizeof cur_sim, "init");
	snprintf(cur_reg, sizeof cur_reg, "unknown");
	snprintf(cur_act, sizeof cur_act, "none");
	cur_signal = -1;
	state_query_soon(1000);		/* as at the end of the bring-up */
	timers(now_ms());
	NOFRAME(0);
	timers(now_ms() + 1100);
	FRAME(0, 0x05, 0x01, 0x02, "");
	FRAME(0, 0x08, 0x05, 0x02, "ff02");
	FRAME(0, 0x07, 0x01, 0x02, "01");
	NOFRAME(0);
	NOFRAME(1);
	NOLINE();
	/* no answer yet: asked again 10 s later, not before */
	timers(now_ms() + 5000);
	NOFRAME(0);
	timers(now_ms() + 11200);
	FRAME(0, 0x05, 0x01, 0x02, "");
	FRAME(0, 0x08, 0x05, 0x02, "ff02");
	FRAME(0, 0x07, 0x01, 0x02, "01");
	/* the answers: the notices' layout */
	feedh(0, 0x05, 0x01, 0x02, "00" "00");
	LINE("sim ready");
	feedh(0, 0x08, 0x05, 0x02, "21" "02" "02" "00" "0000" "00000000" "00" "0000");
	LINE("reg home lte");
	feedh(0, 0x07, 0x01, 0x02, "01" "03" "00" "00");
	LINE("signal 75");
	NOLINE();
	/* a registration state came: no third time */
	timers(now_ms() + 40000);
	NOFRAME(0);
	/* the PS domain's answer is not the voice registration */
	feedh(0, 0x08, 0x05, 0x02, "21" "03" "03");
	NOLINE();
	/* airplane mode off: asked 3 s after the radio comes on */
	cmd("power low");
	FRAME(0, 0x01, 0x07, 0x01, "0100");
	drain_lines();
	timers(now_ms() + 20000);
	NOFRAME(0);			/* not while in low power */
	cmd("power on");
	FRAME(0, 0x01, 0x07, 0x01, "0202");
	drain_lines();
	timers(now_ms() + 1000);
	NOFRAME(0);
	timers(now_ms() + 3100);
	FRAME(0, 0x05, 0x01, 0x02, "");
	FRAME(0, 0x08, 0x05, 0x02, "ff02");
	FRAME(0, 0x07, 0x01, 0x02, "01");
	feedh(0, 0x08, 0x05, 0x03, "21" "02" "03");	/* searching, then home */
	LINE("reg searching lte");
	feedh(0, 0x08, 0x05, 0x03, "21" "02" "02");
	LINE("reg home lte");
	timers(now_ms() + 40000);
	NOFRAME(0);
	/* a client connecting later gets the state at once */
	cmd("sync");
	CHECK(find_line("reg home lte") != NULL, "sync: the registration");
	drain_lines();
}

static void t_rfkill(int *wr)
{
	int p[2];
	pipe2(p, O_NONBLOCK);
	rfkill = p[0];
	*wr = p[1];
	mkdir("sys", 0700);
	mkdir("sys/class", 0700);
	mkdir("sys/class/rfkill", 0700);
	mkdir("sys/class/rfkill/rfkill3", 0700);
	mkdir("sys/class/rfkill/rfkill4", 0700);
	int fd = open("sys/class/rfkill/rfkill3/name", O_WRONLY | O_CREAT, 0600);
	if (write(fd, "modem\n", 6)) {}
	close(fd);
	fd = open("sys/class/rfkill/rfkill4/name", O_WRONLY | O_CREAT, 0600);
	if (write(fd, "other\n", 6)) {}
	close(fd);
	/* ADD of another WWAN switch, blocked: ignored */
	uint8_t e1[8] = { 4, 0, 0, 0, 5, 0, 1, 0 };
	if (write(p[1], e1, 8)) {}
	rfkill_read();
	NOFRAME(0);
	CHECK(!rf_blocked, "another switch was taken");
	/* the modem's, blocked */
	uint8_t e2[8] = { 3, 0, 0, 0, 5, 0, 1, 0 };
	if (write(p[1], e2, 8)) {}
	rfkill_read();
	FRAME(0, 0x01, 0x07, 0x01, "0100");
	LINE("radio low");
	/* Wi-Fi (type 1) changes: ignored */
	uint8_t e3[8] = { 3, 0, 0, 0, 1, 2, 0, 0 };
	if (write(p[1], e3, 8)) {}
	rfkill_read();
	NOFRAME(0);
	/* unblocked */
	uint8_t e4[8] = { 3, 0, 0, 0, 5, 2, 0, 0 };
	if (write(p[1], e4, 8)) {}
	rfkill_read();
	FRAME(0, 0x01, 0x07, 0x01, "0202");
	LINE("radio on");
	/* "power low" from a13-mm, then airplane on and off: the radio comes back on */
	cmd("power low");
	drain_frames();
	drain_lines();
	if (write(p[1], e2, 8)) {}
	rfkill_read();
	NOFRAME(0);
	if (write(p[1], e4, 8)) {}
	rfkill_read();
	FRAME(0, 0x01, 0x07, 0x01, "0202");
	drain_lines();
	/* blocked during an emergency call: the radio stays on */
	char nh[16];
	tohex("112", nh);
	cmdf("dial %s", nh);
	FRAME(0, 0x02, 0x01, 0x01, NULL);
	if (write(p[1], e2, 8)) {}
	rfkill_read();
	NOFRAME(0);
	CHECK(radio_on, "the radio went off during an emergency call");
	feedh(0, 0x02, 0x05, 0x03, "0100" "07" "04" "01" "10");
	/* after the call it follows the switch: low */
	CHECK(rf_blocked, "rf_blocked");
	FRAME(0, 0x01, 0x07, 0x01, "0100");
	find_line("radio low");
	drain_frames();
	drain_lines();
	if (write(p[1], e4, 8)) {}
	rfkill_read();
	drain_frames();
	drain_lines();
	CHECK(radio_on, "radio on at the end");
}

static void t_etc(void)
{
	mkdir("etc", 0700);
	FILE *f = fopen("etc/passwd", "w");
	fprintf(f, "root:x:0:0:root:/root:/bin/bash\n#a13-mm:x:5:5::/:/bin/false\na13-mmx:x:6:6::/:/bin/false\n"
		   "a13-mm:x:%d:%d:a13 telephony:/nonexistent:/usr/sbin/nologin\n",
		(int)getuid(), (int)getgid());
	fclose(f);
	f = fopen("etc/group", "w");
	fprintf(f, "root:x:0:\na13-mm2:x:7:\na13-mm:x:%d:\n", (int)getgid());
	fclose(f);
	CHECK(etc_id("etc/passwd", "a13-mm") == getuid(), "uid %ld", etc_id("etc/passwd", "a13-mm"));
	CHECK(etc_id("etc/group", "a13-mm") == getgid(), "gid %ld", etc_id("etc/group", "a13-mm"));
	CHECK(etc_id("etc/passwd", "root") == 0, "root");
	CHECK(etc_id("etc/passwd", "a13") == -1, "a prefix matched");
	CHECK(etc_id("etc/passwd", "nobody") == -1, "nobody");
	CHECK(etc_id("etc/none", "a13-mm") == -1, "no file");
	f = fopen("etc/bad", "w");
	fprintf(f, "a13-mm:x:abc:1::/:/bin/false\n");
	fclose(f);
	CHECK(etc_id("etc/bad", "a13-mm") == -1, "a broken line");
}

/* the real socket: SO_PEERCRED, line splitting, the sync */
static void t_socket(void)
{
	server_open();
	CHECK(lsock >= 0, "no socket");
	struct stat st;
	stat("run/a13-ril", &st);
	CHECK((st.st_mode & 0777) == 0750, "dir mode %o", st.st_mode & 0777);
	stat("run/a13-ril/mm.sock", &st);
	CHECK((st.st_mode & 0777) == 0660, "socket mode %o", st.st_mode & 0777);
	CHECK(mm_uid == getuid(), "mm_uid %d", (int)mm_uid);
	int s = socket(AF_UNIX, SOCK_STREAM, 0);
	struct sockaddr_un a = { .sun_family = AF_UNIX };
	strcpy(a.sun_path, "run/a13-ril/mm.sock");
	CHECK(connect(s, (struct sockaddr *)&a, sizeof a) == 0, "connect: %s", strerror(errno));
	client_accept();
	int slot = -1;
	for (int i = 1; i < NCLIENTS; i++)
		if (clients[i] >= 0)
			slot = i;
	CHECK(slot > 0, "not accepted");
	if (slot < 0)
		return;
	/* a line in two pieces, and two lines in one */
	if (write(s, "scr", 3)) {}
	client_read(slot);
	NOFRAME(0);
	if (write(s, "een 0\nscreen 1\n", 15)) {}
	client_read(slot);
	FRAME(0, 0x0a, 0x0f, 0x05, "00");
	FRAME(0, 0x0a, 0x0f, 0x05, "01");
	/* both clients hear events */
	feedh(0, 0x05, 0x01, 0x03, "80");
	LINE("sim absent");
	char b[256] = "";
	msleep(20);
	int n = recv(s, b, sizeof b - 1, MSG_DONTWAIT);
	b[n > 0 ? n : 0] = 0;
	CHECK(!strcmp(b, "sim absent\n"), "second client got '%s'", b);
	feedh(0, 0x05, 0x01, 0x03, "00");
	drain_lines();
	/* the client goes */
	close(s);
	client_read(slot);
	CHECK(clients[slot] < 0, "a closed client kept");
	/* another uid is refused */
	mm_uid = getuid() + 1;
	if (getuid() != 0) {
		s = socket(AF_UNIX, SOCK_STREAM, 0);
		connect(s, (struct sockaddr *)&a, sizeof a);
		client_accept();
		int any = 0;
		for (int i = 1; i < NCLIENTS; i++)
			any |= clients[i] >= 0;
		CHECK(!any, "another uid accepted");
		close(s);
	}
	mm_uid = getuid();
}

/* nothing that identifies a person in the log: the test numbers and texts */
static void t_privacy(const char *log)
{
	static const char *const secret[] = {
		"12345", "0123456", "0123", "Hello", "\xd0\x96\xd0\x96", "\xd0\x9f\xd1\x80\xd0\xb8", "+999",
		"31 32 33 34", "30 31 32 33", "0001122", "39 39 39", "c8 32 9b", "21 43 f5", "21 43 65 87", "44*31", "30 30 31 30",
	};
	char *b = NULL;
	size_t len = 0;
	FILE *f = fopen(log, "r");
	if (!f) {
		CHECK(0, "no log %s", log);
		return;
	}
	char tmp[4096];
	size_t r;
	while ((r = fread(tmp, 1, sizeof tmp, f)) > 0) {
		b = realloc(b, len + r + 1);
		memcpy(b + len, tmp, r);
		len += r;
	}
	fclose(f);
	if (!b)
		return;
	b[len] = 0;
	for (unsigned i = 0; i < sizeof secret / sizeof secret[0]; i++) {
		char *p = strstr(b, secret[i]);
		CHECK(!p, "the log has '%s': ...%.60s", secret[i], p ? (p > b + 30 ? p - 30 : b) : "");
	}
	free(b);
}

/* ---- the network's time (NITZ) ---- */

static int fake_synced, sets, rtc_sets;
static struct timespec set_to;
static time_t rtc_to;

static int fake_clock_synced(void) { return fake_synced; }
static int fake_clock_set(const struct timespec *ts) { sets++; set_to = *ts; return 0; }
static int fake_rtc_set(time_t t) { rtc_sets++; rtc_to = t; return 0; }

/* a MISC_TIME_INFO frame for UTC time t, zone in quarter hours */
static void feed_nitz(time_t t, int q)
{
	struct tm tm;
	gmtime_r(&t, &tm);
	uint8_t d[18] = { 0x02, 0x00, tm.tm_year - 100, tm.tm_mon + 1, tm.tm_mday, tm.tm_hour, tm.tm_min,
			  tm.tm_sec, (uint8_t)(int8_t)q, 0xff, 0x04, 0x01, '0', '0', '1', '0', '1', '#' };
	feed(0, 0x0a, 0x05, 0x03, d, sizeof d);
}

static void t_nitz(void)
{
	clock_synced = fake_clock_synced;
	clock_set = fake_clock_set;
	rtc_set = fake_rtc_set;
	time_t now = time(NULL);
	/* NTP keeps the clock: nothing set, even 100 s off */
	fake_synced = 1;
	feed_nitz(now + 100, 12);
	CHECK(sets == 0 && rtc_sets == 0, "set while NTP keeps the clock: %d %d", sets, rtc_sets);
	/* no NTP, the clock agrees (within a second): left alone, the time taken */
	fake_synced = 0;
	feed_nitz(time(NULL), 12);
	CHECK(sets == 0 && nitz_last != 0, "set for a second: %d, taken %ld", sets, (long)nitz_last);
	/* no NTP, 100 s off: the clock and the RTC set to it */
	feed_nitz(now + 100, 12);
	CHECK(sets == 1 && set_to.tv_sec == now + 100 && set_to.tv_nsec == 500000000, "set %d to %ld", sets,
	      (long)set_to.tv_sec);
	CHECK(rtc_sets == 1 && rtc_to == now + 100, "rtc %d to %ld", rtc_sets, (long)rtc_to);
	/* older than the time taken before: not taken */
	feed_nitz(now - 600, -20);
	CHECK(sets == 1, "an older time taken: %d", sets);
	/* a frame laid out as the one recorded in run 12: 2026-11-26 10:00:00 UTC, zone +00:00
	 * (older too: not taken) */
	feedh(0, 0x0a, 0x05, 0x03, "02001a0b1a0a000000ff0401303031303123");
	CHECK(sets == 1, "the old time taken: %d", sets);
	/* that frame on a fresh start, the clock elsewhere: taken */
	nitz_last = 0;
	feedh(0, 0x0a, 0x05, 0x03, "02001a0b1a0a000000ff0401303031303123");
	CHECK(sets == 2 && set_to.tv_sec == 1795687200, "recorded frame: set %d to %ld", sets, (long)set_to.tv_sec);
	/* not a date, or too short: not taken */
	nitz_last = 0;
	feedh(0, 0x0a, 0x05, 0x03, "02001a0d1a0c07030cff0401");
	feedh(0, 0x0a, 0x05, 0x03, "02001a0b");
	CHECK(sets == 2, "a broken report taken: %d", sets);
	NOLINE();
	NOFRAME(0);
	clock_synced = clock_synced_real;
	clock_set = clock_set_real;
	rtc_set = rtc_set_real;
	nitz_last = 0;
}

/* ---- blocked numbers ---- */

static void write_file(const char *path, const char *text)
{
	FILE *f = fopen(path, "w");
	if (f) {
		fputs(text, f);
		fclose(f);
	}
}

/* an incoming call with this number (hex of the list's number field, ton): declined or shown */
static int call_from(int line, const char *numhex, int ton, int declined)
{
	char want[200], l[300];
	int len = (int)strlen(numhex) / 2;
	feedh(0, 0x02, 0x02, 0x03, "");
	FRAME(0, 0x02, 0x06, 0x02, "");
	snprintf(l, sizeof l, "01" "0100" "07" "02" "05" "00" "%02x" "%02x" "%s" "0000", len, ton, numhex);
	feedh(0, 0x02, 0x06, 0x02, l);
	int ok;
	if (declined) {
		ok = expect_frame(line, 0, 0x02, 0x03, 0x01, "");
		no_line(line);
		CHECK(!in_call, "line %d: in_call after the decline", line);
		/* the modem's release: nothing more */
		feedh(0, 0x02, 0x05, 0x03, "0100" "07" "04" "01" "10");
		no_line(line);
	} else {
		char *got = find_line("call 7 in incoming");
		ok = got != NULL;
		checks++;
		if (!ok) {
			fails++;
			printf("FAIL line %d: the call was not shown\n", line);
		}
		no_frame(line, 0);
		feedh(0, 0x02, 0x05, 0x03, "0100" "07" "04" "01" "10");
		snprintf(want, sizeof want, "call 7 in ended");
		CHECK(find_line(want) != NULL, "line %d: no end", line);
	}
	CHECK(!in_call, "line %d: in_call", line);
	return ok;
}
#define CALL_FROM(n, ton, d) call_from(__LINE__, n, ton, d)

static void t_block(void)
{
	char cwd[400], e[600];
	if (!getcwd(cwd, sizeof cwd))
		return;
	drain_lines();
	drain_frames();
	/* the list named by A13_RIL_BLOCKED */
	write_file("blocked.txt", "# blocked\n  +7 (999) 000-11-22  \n900 # a service\n\n");
	setenv("A13_RIL_BLOCKED", "blocked.txt", 1);
	CALL_FROM("3839393930303031313232", 0x21, 1);	/* 89990001122: the same number, nationally */
	CALL_FROM("3939393030303131323220", 0x11, 1);	/* 9990001122 (international, a stray byte) */
	CALL_FROM("3839393930303031313233", 0x21, 0);	/* 89990001123: another */
	CALL_FROM("393030", 0x21, 1);			/* 900 */
	CALL_FROM("39303030", 0x21, 0);			/* 9000 */
	CALL_FROM("", 0x21, 0);				/* hidden, not on the list */
	write_file("blocked.txt", "hidden\n");
	CALL_FROM("", 0x21, 1);				/* hidden, on the list */
	CALL_FROM("393030", 0x21, 0);
	/* the list changed back: read at each call */
	write_file("blocked.txt", "");
	CALL_FROM("", 0x21, 0);
	/* a link is not followed */
	write_file("real.txt", "900\n");
	unlink("blocked.txt");
	if (symlink("real.txt", "blocked.txt") == 0)
		CALL_FROM("393030", 0x21, 0);
	unlink("blocked.txt");
	/* no list: nothing blocked */
	CALL_FROM("393030", 0x21, 0);
	unsetenv("A13_RIL_BLOCKED");
	/* the seat's user's own list, through /etc/passwd's home */
	mkdir("run/systemd", 0700);
	mkdir("run/systemd/seats", 0700);
	mkdir("etc", 0700);
	mkdir("home", 0700);
	mkdir("home/.config", 0700);
	mkdir("home/.config/a13", 0700);
	snprintf(e, sizeof e, "ACTIVE=c1\nACTIVE_UID=%u\n", (unsigned)getuid());
	write_file("run/systemd/seats/seat0", e);
	snprintf(e, sizeof e, "root:x:0:0:root:/root:/bin/sh\nother:x:%u0:%u0::/nowhere:/bin/sh\nme:x:%u:%u:Me:%s/home:/bin/sh\n",
		 (unsigned)getuid(), (unsigned)getgid(), (unsigned)getuid(), (unsigned)getgid(), cwd);
	write_file("etc/passwd", e);
	write_file("home/.config/a13/blocked-numbers", "+79990001122\n");
	if (getuid() != 0) {
		CALL_FROM("2b3739393930303031313232", 0x11, 1);
		CALL_FROM("393030", 0x21, 0);
	}
	/* no active user: nothing read */
	write_file("run/systemd/seats/seat0", "ACTIVE=\n");
	CALL_FROM("2b3739393930303031313232", 0x11, 0);
	unlink("run/systemd/seats/seat0");
	drain_lines();
}

int main(int argc, char **argv)
{
	if (argc < 3) {
		fprintf(stderr, "test-ril FAKE_SPEECHD LOG\n");
		return 2;
	}
	setvbuf(stdout, NULL, _IOLBF, 0);
	setvbuf(stderr, NULL, _IOLBF, 0);
	snprintf(speechd, sizeof speechd, "%s", argv[1]);
	char cwd[512];
	if (!getcwd(cwd, sizeof cwd))
		return 2;
	char e[600];
	snprintf(e, sizeof e, "%s/speechd.log", cwd);
	setenv("SPEECHD_LOG", e, 1);
	snprintf(e, sizeof e, "%s/inhibit.log", cwd);
	setenv("INHIBIT_LOG", e, 1);
	mkdir("run", 0700);
	signal(SIGPIPE, SIG_IGN);
	verbose = 1;
	epfd = epoll_create1(EPOLL_CLOEXEC);
	for (int p = 0; p < 2; p++) {
		int pp[2];
		pipe2(pp, O_CLOEXEC);
		fcntl(pp[0], F_SETFL, O_NONBLOCK);
		frd[p] = pp[0];
		ipc[p] = pp[1];
	}
	int sp[2];
	socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, sp);
	clients[0] = sp[0];
	cli = sp[1];
	sms_load();
	up = 1;
	radio_on = 1;
	cur_signal = -1;
	inhibit_update();

	t_encode_hello();
	t_roundtrip();
	t_decode_alnum();
	t_sms_in_single();
	t_sms_in_concat();
	t_sms_persist();
	t_sms_full();
	t_sms_send();
	t_call_in();
	t_call_out();
	t_block();
	t_emergency();
	t_misc();
	t_nitz();
	t_state_query();
	int rfw;
	t_rfkill(&rfw);
	t_etc();
	t_socket();
	speech_off();
	inhibit_stop();
	fflush(stderr);
	t_privacy(argv[2]);
	printf("%d checks, %d failed\n", checks, fails);
	return fails != 0;
}

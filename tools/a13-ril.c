// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * a13-ril: the SM-A137F's calls and SMS. Talks Samsung IPC (SIPC 4.1) to
 * the modem's call stack on /dev/umts_ipc0 (SIM 1) and /dev/umts_ipc1
 * (SIM 2), as worked out in tools/a13-ipc.c (see README), and gives the
 * desktop's telephony apps the modem through a13-mm (ModemManager's D-Bus
 * API) over a private socket:
 *   - waits for the modem (/sys/kernel/ccci/boot: md1:4), answers both
 *     stacks (MISC_ME_VERSION), enables SIM 1's stack and disables SIM 2's,
 *     all of it no earlier than 45 s after boot (found by trial: answered
 *     some 8 s after boot, Samsung's stack never gets a CS registration
 *     and calls never come, whatever is done afterwards; at 45 s it
 *     registers at once; the reason is not known yet; and no earlier
 *     than 38 s after the modem came up: after the charger screen the
 *     boot is a minute old when it starts, and answered 2 s after it the
 *     modem registered but never said so, 12-09),
 *     asks for the normal phone state (the radio on; low power instead
 *     while the WWAN rfkill "modem" is blocked: airplane mode) and lifts
 *     the call block (without it incoming calls never reach the AP);
 *     then, and a moment after the radio comes on, asks for the SIM, the
 *     registration and the signal (after a restart of a13-ril the modem
 *     is registered already and reports nothing by itself)
 *   - calls: CALL_INCOMING (02:02), then the call list (02:06) for the
 *     caller's number; CALL_STATUS (02:05: 1/2 dialling, 5 alerting,
 *     3 active, 4 released); dialling (02:01; numbers in the modem's or
 *     the standard emergency lists go as emergency calls, also without a
 *     SIM, without service and in airplane mode), answer, release, DTMF
 *     (02:08); from dialling or answering to the release the voice is
 *     a13-speechd's (found next to this program, else in /usr/bin),
 *     started and stopped here
 *   - SMS: answers the modem's SMS device-ready notice (04:07), asks for
 *     the SMS centre (04:0a), takes incoming messages (04:02), writes each
 *     to /var/lib/a13-sms (root only, fsync'ed) and only then acknowledges
 *     it (04:06; when it cannot be kept the answer is "memory full" and the
 *     network sends it again later); concatenated messages are put back
 *     together; a message's files go when an app (Chatty, through a13-mm)
 *     has taken it. Sends SMS (04:01): GSM 7-bit or UCS-2, in parts when
 *     long. Only lengths are logged, never a number or a text
 *   - sleep: holds a logind sleep inhibitor while the radio is on
 *     (A13_RIL_HOLD=radio, the default until the modem can wake the phone
 *     from s2idle), or only for calls and a moment after an SMS
 *     (A13_RIL_HOLD=call); the IPC ports are in epoll with EPOLLWAKEUP, so
 *     a packet that woke the phone keeps it up until it was handled
 *   - the screen state (from a13-callaudio via a13-mm) goes to the modem
 *     (MISC 0a:0f), as Samsung's RIL does, for fewer reports while off
 *   - blocked numbers: an incoming call from a number on the person's
 *     block list (~/.config/a13/blocked-numbers) is declined before it
 *     is shown (see number_blocked())
 *   - the time: the cell network's (NITZ, MISC 0a:05) sets the clock and
 *     the RTC while NTP has not synchronized the clock (see nitz())
 *   - a13-mm's socket: /run/a13-ril/mm.sock (root and the user a13-mm);
 *     events and commands are lines, numbers and texts in hex (see
 *     tell()/client_line())
 *   - takes commands, one per line, on /run/a13-ril.cmd (root only):
 *     answer, hangup, dial NUMBER (the number is never logged: use
 *     a13-dial, which reads it without echo), speaker / earpiece (where
 *     the voice of the next call goes, or of this one: a13-speechd is
 *     told on its stdin and moves it, the modem's speech stays on), mute /
 *     unmute (SIGUSR1/SIGUSR2 to a13-speechd), raw [1:]GG:II:TT[:HEX] (a frame to SIM
 *     1's port, or SIM 2's), svc MODE SUB / svc end MODE (Samsung's
 *     service mode: its screens are logged, identifiers masked), svc
 *     nas|rej|basic|as [SECONDS] (walks to one read-only screen, checking
 *     every screen's title on the way; see svc_walk below), imei (checks
 *     the modem's IMEI: only the field's length and its check digit are
 *     logged, never the number)
 *   - with -v logs every frame, without the bytes that carry identifiers
 *     (cell and area codes, numbers); decodes the modem's "big data"
 *     reports (SVC 0x0d, JSON: registration state and EMM/ESM causes) with
 *     the location and identity fields masked, and the combined attach
 *     result (08:3d, "KEY,value;" text: SMS only, CSFB not preferred ...)
 *   - writes its state to /run/a13-ril.state: "off", "idle", "dialing",
 *     "incoming", "active" (one word, rewritten on every change)
 *
 *   a13-ril [-v]
 */
#define _GNU_SOURCE
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <linux/rtc.h>
#include <sys/epoll.h>
#include <sys/fsuid.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/timex.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#ifndef RUN_DIR		/* -DRUN_DIR=... -DSMS_DIR=... (and the ones below) for tests on a PC */
#define RUN_DIR "/run"
#endif
#ifndef SMS_DIR
#define SMS_DIR "/var/lib/a13-sms"
#endif
#ifndef ETC_DIR
#define ETC_DIR "/etc"
#endif
#ifndef DEV_DIR		/* the modem's ports and /dev/rfkill */
#define DEV_DIR "/dev"
#endif
#ifndef SYS_DIR		/* /sys/kernel/ccci/boot, /sys/class/rfkill */
#define SYS_DIR "/sys"
#endif
#define CMD_FIFO RUN_DIR "/a13-ril.cmd"
#define STATE RUN_DIR "/a13-ril.state"
#define SOCK_DIR RUN_DIR "/a13-ril"
#define SOCK_PATH SOCK_DIR "/mm.sock"

static int verbose;
static int ipc[2] = { -1, -1 };
static uint8_t mseq[2] = { 1, 1 };
static pid_t speech, inhibit;
static int speech_cmd = -1;	/* a13-speechd's stdin: where the voice goes, mid-call */
static int inhibit_what;	/* 1 sleep, 2 sleep:idle */
static int speaker, muted, in_call;
static char speechd[256] = "/usr/bin/a13-speechd";
static int hold_radio = 1;	/* A13_RIL_HOLD=radio (default) or call */
static long hold_until;		/* a moment after an SMS */

static void say(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void say(const char *fmt, ...)
{
	va_list a;
	va_start(a, fmt);
	fputs("a13-ril: ", stderr);
	vfprintf(stderr, fmt, a);
	fputc('\n', stderr);
	va_end(a);
}

static void tell(const char *fmt, ...) __attribute__((format(printf, 1, 2)));

static void state(const char *s)
{
	FILE *f = fopen(STATE ".new", "w");
	if (f) {
		fprintf(f, "%s\n", s);
		fclose(f);
		rename(STATE ".new", STATE);
	}
	say("state %s", s);
}

/* a frame: u16 length, mseq, aseq, group, index, type, data */
static void send_frame(int port, uint8_t group, uint8_t index, uint8_t type, const uint8_t *data, int len)
{
	uint8_t f[512];
	int n = 7 + len;
	if (ipc[port] < 0)
		return;
	if (n > (int)sizeof f) {
		say("ipc%d %02x%02x: %d bytes, too long", port, group, index, len);
		return;
	}
	f[0] = n & 0xff;
	f[1] = n >> 8;
	f[2] = mseq[port]++;
	f[3] = 0xff;
	f[4] = group;
	f[5] = index;
	f[6] = type;
	if (len)
		memcpy(f + 7, data, len);
	if (write(ipc[port], f, n) != n)
		say("ipc%d write %02x%02x: %s", port, group, index, strerror(errno));
	else if (verbose)
		say("ipc%d > %02x%02x type %d", port, group, index, type);
}

/* the modem's stack registers only if answered no sooner than this after
 * it came up (at 45 s after a plain boot it is up at ~7.8 s: 37 s) */
#define READY_WAIT 38000L

static int modem_ready(void)
{
	char b[64] = "";
	FILE *f = fopen(SYS_DIR "/kernel/ccci/boot", "r");
	if (f) {
		if (!fgets(b, sizeof b, f))
			b[0] = 0;
		fclose(f);
	}
	return !strncmp(b, "md1:4", 5);
}

static long now_ms(void);

/*
 * No system sleep: while the radio is on (A13_RIL_HOLD=radio), during a
 * call (also idle actions then) and a moment after an SMS. One
 * systemd-inhibit child holds the lock; it is replaced when what it holds
 * changes.
 */
static int radio_on;		/* the radio is on (not low power, not starting) */

static void inhibit_stop(void)
{
	if (inhibit > 0) {
		kill(inhibit, SIGTERM);
		waitpid(inhibit, NULL, 0);
	}
	inhibit = 0;
	inhibit_what = 0;
}

static void inhibit_update(void)
{
	int want = in_call ? 2 : (hold_radio && radio_on) || now_ms() < hold_until ? 1 : 0;
	if (inhibit > 0 && waitpid(inhibit, NULL, WNOHANG) == inhibit) {
		inhibit = 0;	/* gone by itself: start again */
		inhibit_what = 0;
	}
	if (want == inhibit_what)
		return;
	inhibit_stop();
	if (!want)
		return;
	inhibit = fork();
	if (inhibit == 0) {
		int null = open("/dev/null", O_RDWR);
		if (null >= 0) {
			dup2(null, 0);
			dup2(null, 1);
		}
		execlp("systemd-inhibit", "systemd-inhibit", want == 2 ? "--what=sleep:idle" : "--what=sleep",
		       "--who=a13-ril", want == 2 ? "--why=a call" : "--why=the radio is on: calls and SMS",
		       "--mode=block", "sleep", "infinity", (char *)NULL);
		_exit(127);
	}
	if (inhibit > 0)
		inhibit_what = want;
}

/* a call's voice (a13-speechd) */
static void speech_on(void)
{
	if (speech <= 0) {
		int p[2] = { -1, -1 };
		if (pipe2(p, O_CLOEXEC) < 0)
			p[0] = p[1] = -1;
		speech = fork();
		if (speech == 0) {
			sigset_t us;	/* a13-speechd unblocks them once it handles them */
			sigemptyset(&us);
			sigaddset(&us, SIGUSR1);
			sigaddset(&us, SIGUSR2);
			sigprocmask(SIG_BLOCK, &us, NULL);
			if (p[0] >= 0)
				dup2(p[0], 0);	/* "speaker" / "earpiece" lines */
			execl(speechd, "a13-speechd", speaker ? "speaker" : "earpiece", muted ? "mute" : NULL,
			      (char *)NULL);
			_exit(127);
		}
		if (p[0] >= 0)
			close(p[0]);
		if (speech < 0 && p[1] >= 0) {
			close(p[1]);
			p[1] = -1;
		}
		speech_cmd = p[1];
		if (speech_cmd >= 0)
			fcntl(speech_cmd, F_SETFL, O_NONBLOCK);
		say("voice on (%s%s)", speaker ? "loudspeaker" : "earpiece", muted ? ", muted" : "");
	}
	inhibit_update();
}

static void speech_off(void)
{
	if (speech > 0) {
		kill(speech, SIGTERM);
		waitpid(speech, NULL, 0);
		say("voice off");
	}
	speech = 0;
	if (speech_cmd >= 0)
		close(speech_cmd);
	speech_cmd = -1;
}


/*
 * Which data bytes of a frame may be logged: 1 = yes. Frames with
 * identifiers in them keep only their known harmless bytes.
 */
static int byte_safe(uint8_t group, uint8_t index, int i)
{
	switch (group << 8 | index) {
	case 0x0805:	/* NET_REGIST: act, domain, status, edge, LAC, cell, cause, TAC, ... */
		return !(i >= 4 && i <= 9) && i != 11 && i != 12;
	case 0x0803:	/* NET_CURRENT_PLMN: up to the PLMN; then TAC and cell */
		return i < 9;
	case 0x083c:	/* the serving cell: RAT, EARFCN; cell identity further on */
		return i < 12;
	case 0x0206:	/* CALL_LIST: the first call up to its number */
		return i < 9;
	case 0x0216:	/* CALL_ECC_LIST: the PLMN, then the emergency numbers */
		return i >= 6;
	case 0x0a05:	/* MISC_TIME_INFO: the time, then the PLMN */
		return i < 12;
	case 0x0a02:	/* MISC_ME_IMSI */
	case 0x0a03:	/* MISC_ME_SN (IMEI, serial) */
	case 0x050c:	/* the SMS centre's number */
	case 0x0c06:	/* a caller's number */
	case 0x0201:	/* CALL_OUTGOING (an answer may echo the number) */
	case 0x0402:	/* SMS_INCOMING_MSG: logged by its lengths */
	case 0x0401:	/* SMS_SEND_MSG */
	case 0x040a:	/* the SMS centre's address */
	case 0x040c:	/* SMS centre and memory */
	case 0x0e03:	/* SAT proactive commands */
	case 0x0b05:	/* service mode screens: decoded with masking */
	case 0x0b06:
	case 0x0b0d:	/* big data: decoded with masking */
		return 0;
	}
	return 1;
}

/* a JSON value worth logging (the rest are locations and identities) */
static int mqa_key_safe(const char *k)
{
	static const char *const safe[] = {
		"JVER", "ACT_", "RgSt", "TYPE", "EMMC", "ESMC", "Ctyp", "Csta", "Etyp",
		"RjCu", "EARJ", "GRIP", "TxAS", "HW_V", "SIM1", "SIM2", "NOS1", "NOS2",
		"NUL1", "NUL2", "RCR1", "RCR2", "TR1D", "TR2D", "NS1D", "NS2D", "LOCK",
	};
	for (unsigned i = 0; i < sizeof safe / sizeof safe[0]; i++)
		if (!strcmp(k, safe[i]))
			return 1;
	return 0;
}

/* SVC 0x0d: {"KEY":"value",...}; known harmless keys with their values */
static void log_mqa(int port, const uint8_t *d, int dl)
{
	char out[1024];
	int o = 0, i = 0;
	while (i < dl && d[i] != '{')
		i++;
	while (i < dl && d[i] && o < (int)sizeof out - 80) {
		if (d[i] != '"') {
			i++;
			continue;
		}
		char k[16];
		int kl = 0;
		for (i++; i < dl && d[i] && d[i] != '"'; i++)
			if (kl < (int)sizeof k - 1)
				k[kl++] = d[i];
		k[kl] = 0;
		if (i >= dl || !d[i])
			break;
		i++;
		if (i >= dl || d[i] != ':')
			continue;
		i++;
		char v[40];
		int vl = 0, quoted = i < dl && d[i] == '"';
		if (quoted)
			i++;
		for (; i < dl && d[i] && (quoted ? d[i] != '"' : d[i] != ',' && d[i] != '}'); i++)
			if (vl < (int)sizeof v - 1 && d[i] >= 0x20 && d[i] < 0x7f)
				v[vl++] = d[i];
		v[vl] = 0;
		if (quoted && i < dl && d[i] == '"')
			i++;
		o += snprintf(out + o, sizeof out - o, " %s=%s", k, mqa_key_safe(k) ? v : "<m>");
	}
	out[o] = 0;
	say("ipc%d big data:%s", port, o ? out : " (no JSON)");
}

/*
 * NET 0x3d, the combined attach's result: text, "KEY,value;" pairs (4.19
 * and run 12: "SMS_ONLY,0;CSFB_NOT_PREF,0;", i.e. EPS and non-EPS
 * services, CSFB allowed). Keys are kept when they are words; values
 * longer than 4 characters or with 5 digits in a row are masked.
 */
static void log_attach(int port, const uint8_t *d, int dl)
{
	char out[512];
	int o = 0;
	for (int i = 0; i < dl && d[i] && o < (int)sizeof out - 64;) {
		char k[40], v[40];
		int kl = 0, vl = 0, word = 1;
		for (; i < dl && d[i] && d[i] != ',' && d[i] != ';'; i++)
			if (kl < (int)sizeof k - 1) {
				k[kl++] = d[i];
				if (!(isupper(d[i]) || d[i] == '_'))
					word = 0;
			}
		k[kl] = 0;
		if (i < dl && d[i] == ',')
			for (i++; i < dl && d[i] && d[i] != ';'; i++)
				if (vl < (int)sizeof v - 1)
					v[vl++] = d[i] >= 0x20 && d[i] < 0x7f ? d[i] : '.';
		v[vl] = 0;
		if (i < dl && d[i] == ';')
			i++;
		int digits = 0, run = 0;
		for (int j = 0; j < vl; j++) {
			run = isdigit((unsigned char)v[j]) ? run + 1 : 0;
			if (run > digits)
				digits = run;
		}
		o += snprintf(out + o, sizeof out - o, " %s=%s", word && kl ? k : "<key>",
			      vl <= 4 && digits < 5 ? v : "<m>");
	}
	out[o] = 0;
	say("ipc%d attach result:%s", port, o ? out : " (empty)");
}

/*
 * Service mode screens: a count, then for each line {u8 line, u8 reverse,
 * char text[32]}. Logged when they change, without the lines and values
 * that could identify the phone, the SIM or the cell.
 */
static int word_secret(const char *w)
{
	static const char *const secret[] = {
		"IMEI", "IMSI", "ICCID", "MSISDN", "MEID", "ESN", "SERIAL", "S/N",
		"GUTI", "TMSI", "NUMBER", "MDN", "MIN",
	};
	for (unsigned i = 0; i < sizeof secret / sizeof secret[0]; i++)
		if (strcasestr(w, secret[i]))
			return 1;
	return 0;
}

static void mask_line(char *t)
{
	/* a line naming an identity: dropped whole */
	if (word_secret(t)) {
		strcpy(t, "<line masked>");
		return;
	}
	/* values after location keys, and long digit or hex runs */
	static const char *const loc[] = {
		"TAC", "LAC", "CELL", "CID", "ECI", "CI:", "CI ", "RAC", "NID", "SID", "BSID",
		"PCI", "PSC", "BSIC", "PLMN", "MCC", "MNC", "MMEC", "MMEGI", "GUMMEI",
	};
	for (unsigned k = 0; k < sizeof loc / sizeof loc[0]; k++) {
		char *p = t;
		while ((p = strcasestr(p, loc[k]))) {
			p += strlen(loc[k]);
			while (*p == ' ' || *p == ':' || *p == '=' || *p == '[')
				p++;
			while (*p && *p != ' ' && *p != ',' && *p != ']' && *p != ')')
				*p++ = '*';
		}
	}
	for (char *p = t; *p;) {
		char *q = p;
		int digits = 0;
		while (isxdigit((unsigned char)*q)) {
			digits += isdigit((unsigned char)*q) != 0;
			q++;
		}
		if (q - p >= 5 && digits > 0)
			memset(p, '*', q - p);
		p = q > p ? q : p + 1;
	}
}

static long now_ms(void)
{
	struct timespec t;
	clock_gettime(CLOCK_MONOTONIC, &t);
	return t.tv_sec * 1000L + t.tv_nsec / 1000000;
}

static void svc_walk_screen(int lines, const char *title);

static void log_screen(int port, const uint8_t *d, int dl)
{
	static char last[64][33];
	static int last_n = -1;
	static long last_ms;
	int n = dl > 0 ? d[0] : 0, changed = n != last_n;
	char text[64][33];
	if (n > 64)
		n = 64;
	for (int l = 0; l < n; l++) {
		const uint8_t *r = d + 1 + 34 * l;
		if (1 + 34 * (l + 1) > dl) {
			n = l;
			break;
		}
		int k;
		for (k = 0; k < 32 && r[2 + k]; k++)
			text[l][k] = r[2 + k] >= 0x20 && r[2 + k] < 0x7f ? r[2 + k] : '.';
		while (k > 0 && text[l][k - 1] == ' ')
			k--;
		text[l][k] = 0;
		mask_line(text[l]);
		if (l >= last_n || strcmp(text[l], last[l]))
			changed = 1;
	}
	if (port == 0 && n > 0)
		svc_walk_screen(n, text[0]);
	/* a refreshing screen: at most one a second unless its title changed */
	if (changed && last_n > 0 && n > 0 && !strcmp(text[0], last[0]) && now_ms() - last_ms < 1000)
		changed = 0;
	if (!changed)
		return;
	last_ms = now_ms();
	say("ipc%d service mode screen, %d lines:", port, n);
	for (int l = 0; l < n; l++) {
		if (text[l][0])
			say("  svc %2d: %s", l, text[l]);
		strcpy(last[l], text[l]);
	}
	last_n = n;
}

/*
 * MISC_ME_SN answer: {u8 type, u8 length, char data[32]}; type 1 is the
 * IMEI. The field is data[0..length-1]; anything after it in data[] (run
 * 11 saw 17 digits in the whole payload) is not part of it. Only the
 * lengths and the check are logged, never a digit.
 */
static void check_imei(const uint8_t *d, int dl)
{
	if (dl < 2) {
		say("imei: short answer (%d bytes)", dl);
		return;
	}
	int type = d[0], len = d[1], room = dl - 2;
	const uint8_t *f = d + 2;
	int flen = len < room ? len : room, lead = 0, other = 0, after = 0, zeros = 1, sum = 0;
	while (lead < flen && isdigit(f[lead]))
		lead++;
	for (int i = lead; i < flen; i++)
		if (f[i])
			other++;
	for (int i = flen; i < room; i++)
		if (isdigit(f[i]))
			after++;
	if (lead >= 15) {
		/* Luhn over the first 15 digits: the 15th is the check digit */
		for (int i = 0; i < 15; i++) {
			int x = f[14 - i] - '0';
			if (i & 1) {
				x *= 2;
				if (x > 9)
					x -= 9;
			}
			sum += x;
			if (f[i] != '0')
				zeros = 0;
		}
	}
	say("imei: type %d, length byte %d, %d leading digits, %d other bytes in the field, %d digits after it",
	    type, len, lead, other, after);
	if (lead == 15)
		say("imei: 15 digits, check digit %s%s", sum % 10 ? "wrong" : "ok", zeros ? ", all zero" : "");
	else if (lead == 16)
		say("imei: 16 digits: an IMEISV (14 digits and a 2-digit software version, no check digit)");
	else if (lead > 15)
		say("imei: %d digits: the first 15 check %s%s", lead, sum % 10 ? "wrong" : "ok",
		    zeros ? ", all zero" : "");
	else
		say("imei: not a 15-digit IMEI (%d digits)", lead);
	sum = 0;
}

/*
 * Service-mode walks to read-only screens. The modem keeps the menu as a
 * path of keys ('0'-'9' push a digit, '\\' pops one); SVC_ENTER mode 1
 * with a sub-type sets the starting point (0: the DEBUG SCREEN menu,
 * 0x23: the MAIN MENU). Each key is sent only when the screen on show has
 * the expected title, so a lost or ignored key ends the walk (SVC_END,
 * when no expected screen came within 4 s) instead of landing somewhere
 * else. After a key the modem first echoes it (a one-line screen holding
 * the digit; run 12) and may show the old screen once more; the next
 * screen follows some 50 ms later: anything that is not the expected
 * screen is waited out, never answered with a key. Read from the modem
 * image's menu table (handlers checked: these show data and change nothing):
 *   nas   DEBUG 2 1      MM/GMM/EMM information, SIM 1
 *   rej   DEBUG 2 3 2    GMM/EMM reject information (never 2 3 4: it clears it)
 *   basic DEBUG 1 1      basic information, SIM 1
 *   as    MAIN 1 2 1 1   AS information, SIM 1 (never ... 1 2: 4RxD test mode)
 */
struct svc_walk {
	const char *name;
	uint8_t sub;
	const char *keys;
	const char *title[5];	/* expected before each key */
};

static const struct svc_walk walks[] = {
	{ "nas", 0x00, "21", { "DEBUG SCREEN", "NAS INFORMATION" } },
	{ "rej", 0x00, "232", { "DEBUG SCREEN", "NAS INFORMATION", "REJECT Inform" } },
	{ "basic", 0x00, "11", { "DEBUG SCREEN", "BASIC INFORMATION: SELECT SIM" } },
	{ "as", 0x23, "1211", { "MAIN MENU", "PROTOCOL MENU", "AS INFORMATION: SELECT SIM",
				"AS INFORMATION - SIM1" } },
};

static const struct svc_walk *walk;
static int walk_step;		/* keys sent so far */
static long walk_deadline;	/* for the next expected screen */
static long walk_key_due;	/* when to send the next key, 0: none */
static long walk_end_due;	/* when to leave the final screen, 0: never */
static int walk_secs;

static void svc_end(void)
{
	uint8_t e = 1;
	send_frame(0, 0x0b, 0x02, 0x03, &e, 1);	/* SVC_END, mode 1 */
}

static void svc_walk_stop(const char *why)
{
	if (!walk)
		return;
	say("svc %s: %s; leaving service mode", walk->name, why);
	walk = NULL;
	walk_key_due = walk_end_due = 0;
	svc_end();
}

static void svc_walk_start(const char *name, int secs)
{
	for (unsigned i = 0; i < sizeof walks / sizeof walks[0]; i++) {
		if (strcmp(name, walks[i].name))
			continue;
		if (walk)
			svc_walk_stop("a new walk");
		walk = &walks[i];
		walk_step = 0;
		walk_secs = secs > 0 && secs <= 120 ? secs : 15;
		walk_key_due = walk_end_due = 0;
		walk_deadline = now_ms() + 4000;
		uint8_t e[3] = { 1, walk->sub, 0x10 };
		send_frame(0, 0x0b, 0x01, 0x03, e, 3);	/* SVC_ENTER, mode 1 */
		say("svc %s: entered (sub-type %#x), %d keys to go", walk->name, walk->sub,
		    (int)strlen(walk->keys));
		return;
	}
	say("svc walks: nas, rej, basic, as [SECONDS]");
}

static void svc_walk_screen(int lines, const char *title)
{
	int nkeys;
	static char seen[33];
	if (!walk || walk_key_due)
		return;
	nkeys = strlen(walk->keys);
	/* the key's echo: one line, the digit alone */
	if (lines == 1 && walk_step > 0 && title[0] == walk->keys[walk_step - 1] && !title[1])
		return;
	/* the screen before the last key, shown again: not the answer yet */
	if (walk_step > 0 && strstr(title, walk->title[walk_step - 1]) &&
	    (walk_step >= nkeys || !strstr(title, walk->title[walk_step])))
		return;
	if (walk_step >= nkeys) {
		if (!walk_end_due) {
			say("svc %s: on the screen, for %d s", walk->name, walk_secs);
			walk_end_due = now_ms() + walk_secs * 1000L;
		}
		return;
	}
	if (!strstr(title, walk->title[walk_step])) {
		/* not (yet) the expected screen: wait, the deadline ends the walk */
		if (strncmp(seen, title, sizeof seen - 1)) {
			snprintf(seen, sizeof seen, "%s", title);
			say("svc %s: waiting for '%s' (key %d), on show '%s'", walk->name,
			    walk->title[walk_step], walk_step + 1, title);
		}
		return;
	}
	seen[0] = 0;
	walk_key_due = now_ms() + 400;
}

/* from the main loop: keys and deadlines; returns ms until the next event */
static long svc_walk_tick(void)
{
	long now = now_ms(), next = 1000;
	if (!walk)
		return next;
	if (walk_key_due && now >= walk_key_due) {
		uint8_t k = walk->keys[walk_step++];
		send_frame(0, 0x0b, 0x03, 0x03, &k, 1);	/* SVC_PRO_KEYCODE */
		say("svc %s: key %c (%d of %d)", walk->name, k, walk_step, (int)strlen(walk->keys));
		walk_key_due = 0;
		walk_deadline = now + 4000;
	}
	if (walk_end_due && now >= walk_end_due) {
		svc_walk_stop("done");
		return next;
	}
	if (!walk_end_due && !walk_key_due && now >= walk_deadline) {
		svc_walk_stop("no screen in time");
		return next;
	}
	if (walk_key_due && walk_key_due - now < next)
		next = walk_key_due - now;
	if (walk_end_due && walk_end_due - now < next)
		next = walk_end_due - now;
	if (!walk_end_due && !walk_key_due && walk_deadline - now < next)
		next = walk_deadline - now;
	return next > 0 ? next : 0;
}

/* ---- text: UTF-8, GSM 7-bit, UCS-2 ---- */

/* UTF-8 of one code point */
static int utf8(unsigned c, char *o)
{
	if (c < 0x80) {
		o[0] = c;
		return 1;
	}
	if (c < 0x800) {
		o[0] = 0xc0 | c >> 6;
		o[1] = 0x80 | (c & 0x3f);
		return 2;
	}
	if (c < 0x10000) {
		o[0] = 0xe0 | c >> 12;
		o[1] = 0x80 | (c >> 6 & 0x3f);
		o[2] = 0x80 | (c & 0x3f);
		return 3;
	}
	o[0] = 0xf0 | c >> 18;
	o[1] = 0x80 | (c >> 12 & 0x3f);
	o[2] = 0x80 | (c >> 6 & 0x3f);
	o[3] = 0x80 | (c & 0x3f);
	return 4;
}

/* the next code point of a UTF-8 string (U+FFFD for a broken sequence) */
static unsigned utf8_next(const char **ps)
{
	const uint8_t *s = (const uint8_t *)*ps;
	unsigned c = *s++;
	int more = c >= 0xf0 ? 3 : c >= 0xe0 ? 2 : c >= 0xc0 ? 1 : 0;
	if (c >= 0x80 && !more) {
		*ps = (const char *)s;
		return 0xfffd;
	}
	if (more)
		c &= 0x3f >> more;
	for (; more; more--) {
		if ((*s & 0xc0) != 0x80) {
			*ps = (const char *)s;
			return 0xfffd;
		}
		c = c << 6 | (*s++ & 0x3f);
	}
	*ps = (const char *)s;
	return c;
}

/* the GSM 7-bit default alphabet (23.038), as UCS-2 */
static const uint16_t gsm7[128] = {
	'@', 0xa3, '$', 0xa5, 0xe8, 0xe9, 0xf9, 0xec, 0xf2, 0xc7, '\n', 0xd8, 0xf8, '\r', 0xc5, 0xe5,
	0x394, '_', 0x3a6, 0x393, 0x39b, 0x3a9, 0x3a0, 0x3a8, 0x3a3, 0x398, 0x39e, 0x1b, 0xc6, 0xe6, 0xdf, 0xc9,
	' ', '!', '"', '#', 0xa4, '%', '&', '\'', '(', ')', '*', '+', ',', '-', '.', '/',
	'0', '1', '2', '3', '4', '5', '6', '7', '8', '9', ':', ';', '<', '=', '>', '?',
	0xa1, 'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O',
	'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z', 0xc4, 0xd6, 0xd1, 0xdc, 0xa7,
	0xbf, 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n', 'o',
	'p', 'q', 'r', 's', 't', 'u', 'v', 'w', 'x', 'y', 'z', 0xe4, 0xf6, 0xf1, 0xfc, 0xe0,
};

static const struct { uint8_t code; uint16_t c; } gsm7x[] = {
	{ 0x0a, '\f' }, { 0x14, '^' }, { 0x28, '{' }, { 0x29, '}' }, { 0x2f, '\\' },
	{ 0x3c, '[' }, { 0x3d, '~' }, { 0x3e, ']' }, { 0x40, '|' }, { 0x65, 0x20ac },
};

static unsigned gsm7_ext(unsigned code)
{
	for (unsigned i = 0; i < sizeof gsm7x / sizeof gsm7x[0]; i++)
		if (gsm7x[i].code == code)
			return gsm7x[i].c;
	return ' ';
}

/* a code point in GSM 7-bit: the septet, 0x1b00|ext for the extension table, -1 none */
static int gsm7_code(unsigned c)
{
	if (c == 0x1b)
		return -1;
	for (int i = 0; i < 128; i++)
		if (gsm7[i] == c)
			return i;
	for (unsigned i = 0; i < sizeof gsm7x / sizeof gsm7x[0]; i++)
		if (gsm7x[i].c == c)
			return 0x1b00 | gsm7x[i].code;
	return -1;
}

/* ---- SMS-DELIVER (23.040) ---- */

struct deliver {
	char from[128];
	char ts[40];		/* ISO 8601 */
	int ref, total, seq;	/* concatenation: 0 if none */
	char *text;		/* UTF-8, malloc'ed */
	int chars;
};

static int sms_address(const uint8_t *a, int ndigits, int ton, char *out, int room)
{
	int o = 0;
	if ((ton & 0x70) == 0x10 && o < room - 1)
		out[o++] = '+';
	for (int i = 0; i < ndigits && o < room - 1; i++) {
		int x = i & 1 ? a[i / 2] >> 4 : a[i / 2] & 0x0f;
		out[o++] = x < 10 ? '0' + x : x == 10 ? '*' : x == 11 ? '#' : '?';
	}
	out[o] = 0;
	return o;
}

static int bcd(uint8_t b) { return (b & 0x0f) * 10 + (b >> 4); }

/* the service centre's time stamp to ISO 8601 */
static void sms_ts(const uint8_t *t, char *out, size_t room)
{
	int tz = (t[6] & 0x07) * 10 + (t[6] >> 4);	/* quarters of an hour */
	int neg = t[6] & 0x08;
	snprintf(out, room, "20%02d-%02d-%02dT%02d:%02d:%02d%c%02d:%02d", bcd(t[0]), bcd(t[1]), bcd(t[2]),
		 bcd(t[3]), bcd(t[4]), bcd(t[5]), neg ? '-' : '+', tz / 4, tz % 4 * 15);
}

/*
 * An SMS-DELIVER TPDU to its sender, time, concatenation and text.
 * Returns 0, -1 if it is not an SMS-DELIVER we read.
 */
static int sms_decode(const uint8_t *t, int tl, struct deliver *d)
{
	int i = 0, o = 0, chars = 0;
	memset(d, 0, sizeof *d);
	if (tl < 1 || (t[0] & 0x03) != 0)	/* not SMS-DELIVER */
		return -1;
	int udhi = t[0] & 0x40;
	i = 1;
	if (i + 2 > tl)
		return -1;
	int nd = t[i], ton = t[i + 1];
	if (i + 2 + (nd + 1) / 2 > tl)
		return -1;
	if ((ton & 0x70) == 0x50) {	/* alphanumeric: 7-bit packed */
		int o2 = 0;
		for (int k = 0; k < nd * 4 / 7 && o2 < (int)sizeof d->from - 4; k++) {
			int bit = k * 7, by = 2 + i + bit / 8;
			if (by >= tl)
				break;
			unsigned c = t[by] >> (bit % 8);
			if (bit % 8 > 1 && by + 1 < tl)
				c |= t[by + 1] << (8 - bit % 8);
			o2 += utf8(gsm7[c & 0x7f], d->from + o2);
		}
		d->from[o2] = 0;
	} else
		sms_address(t + i + 2, nd, ton, d->from, sizeof d->from);
	i += 2 + (nd + 1) / 2;
	if (i + 2 + 7 + 1 > tl)
		return -1;
	int dcs = t[i + 1];
	sms_ts(t + i + 2, d->ts, sizeof d->ts);
	i += 2 + 7;		/* PID, DCS, the service centre's time stamp */
	int udl = t[i++];
	int alphabet = (dcs & 0xc0) == 0 ? dcs >> 2 & 3 : (dcs & 0xf0) == 0xf0 ? dcs >> 2 & 1 : 0;
	const uint8_t *ud = t + i;
	int udbytes = tl - i;
	int skip = 0;		/* the user data header, in octets */
	if (udhi && udbytes > 0) {
		skip = ud[0] + 1;
		for (int k = 1; k + 1 < skip && k + 1 < udbytes;) {
			int iei = ud[k], l = ud[k + 1];
			if (iei == 0x00 && l == 3 && k + 4 < udbytes) {
				d->ref = ud[k + 2];
				d->total = ud[k + 3];
				d->seq = ud[k + 4];
			} else if (iei == 0x08 && l == 4 && k + 5 < udbytes) {
				d->ref = ud[k + 2] << 8 | ud[k + 3];
				d->total = ud[k + 4];
				d->seq = ud[k + 5];
			}
			k += 2 + l;
		}
		if (d->total < 2 || d->seq < 1 || d->seq > d->total)
			d->ref = d->total = d->seq = 0;
	}
	int room = 4 * 170 + 8;
	d->text = malloc(room);
	if (!d->text)
		return -1;
	if (alphabet == 0) {	/* 7-bit packed */
		int first = skip ? (skip * 8 + 6) / 7 : 0;
		int esc = 0;
		for (int k = first; k < udl && o < room - 5; k++) {
			int bit = k * 7, by = bit / 8;
			if (by >= udbytes)
				break;
			unsigned c = ud[by] >> (bit % 8);
			if (bit % 8 > 1 && by + 1 < udbytes)
				c |= ud[by + 1] << (8 - bit % 8);
			c &= 0x7f;
			if (esc) {
				o += utf8(gsm7_ext(c), d->text + o);
				esc = 0;
				chars++;
			} else if (c == 0x1b)
				esc = 1;
			else {
				o += utf8(gsm7[c], d->text + o);
				chars++;
			}
		}
	} else if (alphabet == 2) {	/* UCS-2 (UTF-16 in practice) */
		for (int k = skip; k + 1 < udl && k + 1 < udbytes && o < room - 5; k += 2) {
			unsigned c = ud[k] << 8 | ud[k + 1];
			if (c >= 0xd800 && c < 0xdc00 && k + 3 < udl && k + 3 < udbytes) {
				unsigned lo = ud[k + 2] << 8 | ud[k + 3];
				if (lo >= 0xdc00 && lo < 0xe000) {
					c = 0x10000 + ((c - 0xd800) << 10) + (lo - 0xdc00);
					k += 2;
				}
			}
			if (c >= 0xd800 && c < 0xe000)
				c = 0xfffd;
			o += utf8(c, d->text + o);
			chars++;
		}
	} else {		/* 8-bit data: as hex */
		for (int k = skip; k < udl && k < udbytes && o < room - 3; k++) {
			o += snprintf(d->text + o, room - o, "%02x", ud[k]);
			chars++;
		}
	}
	d->text[o] = 0;
	d->chars = chars;
	return 0;
}

/* ---- received SMS, kept on disk until an app has them ---- */

#define NPARTS 256

struct part {
	unsigned key;		/* N of N.pdu */
	time_t when;
	struct deliver d;
	int shown;		/* told to a13-mm (as a message or part of one) */
};

static struct part parts[NPARTS];
static int nparts;
static unsigned next_key = 1;

static void part_drop(int i)
{
	free(parts[i].d.text);
	parts[i] = parts[--nparts];
	memset(&parts[nparts], 0, sizeof parts[nparts]);
}

/* the SMSC and the TPDU of N.pdu (as the modem gave them) to a part */
static int part_add(unsigned key, const uint8_t *p, int plen, time_t when)
{
	int smsc = plen > 0 ? p[0] + 1 : 0;
	if (nparts >= NPARTS || smsc > plen)
		return -1;
	struct part *pt = &parts[nparts];
	memset(pt, 0, sizeof *pt);
	if (sms_decode(p + smsc, plen - smsc, &pt->d) < 0) {
		free(pt->d.text);
		memset(pt, 0, sizeof *pt);
		return -1;
	}
	pt->key = key;
	pt->when = when;
	nparts++;
	return 0;
}

static int fsync_dir(const char *dir)
{
	int fd = open(dir, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
	if (fd < 0)
		return -1;
	int r = fsync(fd);
	close(fd);
	return r;
}

/* N.pdu written whole and on the disk before the message is acknowledged */
static int sms_store(unsigned key, const uint8_t *p, int len)
{
	char tmp[64], fin[64];
	snprintf(tmp, sizeof tmp, SMS_DIR "/.%u.tmp", key);
	snprintf(fin, sizeof fin, SMS_DIR "/%u.pdu", key);
	int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
	if (fd < 0)
		return -1;
	int ok = write(fd, p, len) == len && fsync(fd) == 0;
	ok = close(fd) == 0 && ok;
	if (!ok || rename(tmp, fin) < 0 || fsync_dir(SMS_DIR) < 0) {
		unlink(tmp);
		return -1;
	}
	return 0;
}

static void sms_load(void)
{
	mkdir(SMS_DIR, 0700);
	chmod(SMS_DIR, 0700);
	DIR *dir = opendir(SMS_DIR);
	if (!dir) {
		say("sms: %s: %s", SMS_DIR, strerror(errno));
		return;
	}
	struct dirent *e;
	int n = 0, bad = 0;
	while ((e = readdir(dir))) {
		unsigned key;
		char ext[8];
		if (sscanf(e->d_name, "%u.%7s", &key, ext) != 2 || strcmp(ext, "pdu"))
			continue;
		char path[300];
		snprintf(path, sizeof path, SMS_DIR "/%s", e->d_name);
		uint8_t b[400];
		int fd = open(path, O_RDONLY | O_CLOEXEC);
		if (fd < 0)
			continue;
		struct stat st;
		fstat(fd, &st);
		int len = read(fd, b, sizeof b);
		close(fd);
		if (key >= next_key)
			next_key = key + 1;
		if (len <= 0 || part_add(key, b, len, st.st_mtime) < 0)
			bad++;
		else
			n++;
	}
	closedir(dir);
	say("sms: %d kept message parts in " SMS_DIR "%s", n, bad ? " (some not readable, left there)" : "");
}

static void sms_unlink(unsigned key)
{
	char path[64];
	snprintf(path, sizeof path, SMS_DIR "/%u.pdu", key);
	unlink(path);
}

/*
 * The messages: single parts, and concatenated ones when complete (or
 * an hour after their first part, with what came). cb gets the key (the
 * lowest part key), the parts in order and their count.
 */
static int same_message(const struct part *a, const struct part *b)
{
	return a->d.total && a->d.ref == b->d.ref && a->d.total == b->d.total && !strcmp(a->d.from, b->d.from);
}

static void sms_messages(void (*cb)(struct part **, int))
{
	int done[NPARTS] = { 0 };
	time_t now = time(NULL);
	for (int i = 0; i < nparts; i++) {
		if (done[i])
			continue;
		struct part *grp[16] = { 0 };
		int have = 0;
		if (!parts[i].d.total) {
			done[i] = 1;
			grp[0] = &parts[i];
			cb(grp, 1);
			continue;
		}
		int total = parts[i].d.total > 16 ? 16 : parts[i].d.total;
		time_t first = parts[i].when;
		for (int j = i; j < nparts; j++)
			if (!done[j] && same_message(&parts[i], &parts[j])) {
				done[j] = 1;
				int s = parts[j].d.seq - 1;
				if (s >= 0 && s < 16 && !grp[s]) {
					grp[s] = &parts[j];
					have++;
				}
				if (parts[j].when < first)
					first = parts[j].when;
			}
		if (have < total && now - first < 3600)
			continue;	/* the rest may still come */
		struct part *in_order[16];
		int n = 0;
		for (int s = 0; s < total; s++)
			if (grp[s])
				in_order[n++] = grp[s];
		cb(in_order, n);
	}
}

static int client_count(void);

/* "sms KEY TIMESTAMP NUMBERHEX TEXTHEX" */
static void tell_message(struct part **g, int n)
{
	static const char h[] = "0123456789abcdef";
	size_t tl = 0;
	unsigned key = g[0]->key;
	for (int i = 0; i < n; i++) {
		tl += strlen(g[i]->d.text);
		if (g[i]->key < key)
			key = g[i]->key;
	}
	char *line = malloc(2 * tl + 2 * 128 + 128);
	if (!line)
		return;
	int o = sprintf(line, "sms %u %s ", key, g[0]->d.ts[0] ? g[0]->d.ts : "-");
	const char *f = g[0]->d.from;
	if (!*f)
		line[o++] = '-';
	for (; *f; f++) {
		line[o++] = h[(uint8_t)*f >> 4];
		line[o++] = h[(uint8_t)*f & 15];
	}
	line[o++] = ' ';
	if (!tl)
		line[o++] = '-';
	for (int i = 0; i < n; i++)
		for (const char *t = g[i]->d.text; *t; t++) {
			line[o++] = h[(uint8_t)*t >> 4];
			line[o++] = h[(uint8_t)*t & 15];
		}
	line[o] = 0;
	tell("%s", line);
	free(line);
	for (int i = 0; i < n; i++)
		g[i]->shown = 1;
}

static int show_all;

static void tell_new(struct part **g, int n)
{
	int fresh = show_all;
	for (int i = 0; i < n; i++)
		if (!g[i]->shown)
			fresh = 1;
	if (fresh)
		tell_message(g, n);
}

/* tell a13-mm what it has not seen (all of it: all = 1) */
static void sms_tell(int all)
{
	if (!client_count())
		return;
	show_all = all;
	sms_messages(tell_new);
}

/* an app has message KEY: its parts' files go */
static void sms_delete(unsigned key)
{
	int i;
	for (i = 0; i < nparts && parts[i].key != key; i++)
		;
	if (i == nparts)
		return;
	struct part ref = parts[i];
	int gone = 0;
	for (int j = nparts - 1; j >= 0; j--)
		if (parts[j].key == key || (ref.d.total && same_message(&ref, &parts[j]))) {
			sms_unlink(parts[j].key);
			part_drop(j);
			gone++;
		}
	fsync_dir(SMS_DIR);
	say("sms %u: taken by an app, %d part(s) removed", key, gone);
}

/*
 * SMS_INCOMING_MSG (04:02 NOTI), as Samsung's RIL reads it: format
 * (1 CDMA, 2 GSM), type, u16 SIM index, the message's TPID, the length of
 * what follows, then the SMSC address (its length byte first) and the
 * TPDU. The acknowledgement SMS_DELIVER_REPORT (04:06 EXEC): format, u16
 * cause (0: received; 0x8016: memory full, the network tries later), the
 * TPID, 0.
 */
static void sms_incoming(int port, const uint8_t *d, int dl)
{
	if (dl < 6) {
		say("ipc%d sms: short incoming message (%d bytes)", port, dl);
		return;
	}
	int format = d[0], type = d[1], tpid = d[4], plen = d[5];
	const uint8_t *p = d + 6;
	if (plen > dl - 6)
		plen = dl - 6;
	int smsc = plen > 0 ? p[0] + 1 : 0;
	uint16_t cause = 0;
	hold_until = now_ms() + 15000;	/* time for a13-mm and the app */
	inhibit_update();
	int deliver = format == 2 && smsc < plen && (p[smsc] & 0x03) == 0;
	if (deliver) {
		unsigned key = next_key++;
		if (sms_store(key, p, plen) < 0) {
			say("ipc%d sms: cannot keep it (%s): answered \"memory full\"", port, strerror(errno));
			cause = 0x8016;
		} else if (part_add(key, p, plen, time(NULL)) < 0) {
			say("ipc%d sms %u: kept, not decoded (%d bytes)", port, key, plen);
		} else {
			struct part *pt = &parts[nparts - 1];
			say("ipc%d sms %u: incoming, type %d, %d bytes (SMSC %d), %d characters%s, kept", port, key,
			    type, plen, smsc, pt->d.chars, pt->d.total ? " (a part)" : "");
		}
	} else
		say("ipc%d sms: format %d, not an SMS-DELIVER (%d bytes): acknowledged, not kept", port, format, plen);
	uint8_t r[5] = { (uint8_t)(format == 1 ? 1 : 2), (uint8_t)(cause & 0xff), (uint8_t)(cause >> 8),
			 (uint8_t)tpid, 0 };
	send_frame(port, 0x04, 0x06, 0x01, r, sizeof r);
	if (cause == 0)
		say("ipc%d sms: acknowledged", port);
	sms_tell(0);
}

/* ---- sending SMS (SMS_SEND_MSG 04:01) ---- */

/*
 * SMS_SEND_MSG 04:01 EXEC, as the stock RIL sends it on the wire:
 * format (2 GSM), "more messages" (1: more parts follow, 2: the last or
 * only one), the domain (0, the stock RIL's default),
 * the length of what follows, the SMSC address (its length byte first; 0:
 * the SIM's) and the TPDU. The answer, 04:01 RESP: format, u16 cause (0
 * sent; 0x8000 + the RP cause when not), TP-MR, the report's length and
 * the report.
 */
static uint8_t smsc_pdu[12] = { 0 };	/* from SMS_SVC_CENTER_ADDR (04:0a) */
static int smsc_len = 1;

struct outmsg {
	unsigned tag;
	int nparts, next;
	uint8_t tpdu[8][176];
	int tlen[8];
	long deadline;
	int waiting;		/* for the answer to part next-1 */
	int taken;		/* the modem's GEN_RESP 0x8000 for it */
	unsigned mr;
};

/*
 * How long a part waits for its result. The first test on the phone
 * (2026-11-27): the message reached the other phone, but no 04:01 RESP
 * type 2 came within 60 s (or it came in a form not read then), and the
 * app had given up after 25 s (GDBus's default timeout) anyway. Now any
 * 04:01 from the modem (RESP, NOTI or INDI, either port) is the result,
 * every frame's header is logged while a part waits, and a part the modem
 * neither refused (GEN_RESP) nor failed (an RP cause) within 15 s counts
 * as sent.
 */
#ifndef SMS_PART_MS
#define SMS_PART_MS 15000
#endif

static struct outmsg *out_q[8];
static int out_n;

/* SMS-SUBMIT TPDUs for a number and a UTF-8 text; parts, -1 if too long */
static int sms_encode(struct outmsg *m, const char *number, const char *text)
{
	unsigned cps[1300];
	int ncp = 0, gsm = 1, septets = 0;
	for (const char *s = text; *s && ncp < 1300;) {
		unsigned c = utf8_next(&s);
		cps[ncp++] = c;
		int g = gsm7_code(c);
		if (g < 0)
			gsm = 0;
		else
			septets += g > 0xff ? 2 : 1;
	}
	int units = 0;
	for (int i = 0; i < ncp; i++)
		units += cps[i] >= 0x10000 ? 2 : 1;
	int single = gsm ? septets <= 160 : units <= 70;
	int per = gsm ? 153 : 67;
	int ref = rand() & 0xff;
	/* split into parts (positions in cps) */
	int start[9], np = 0, i = 0;
	while (i < ncp || np == 0) {
		if (np == 8)
			return -1;
		start[np++] = i;
		if (single) {
			i = ncp;
			break;
		}
		int used = 0;
		while (i < ncp) {
			int w = gsm ? (gsm7_code(cps[i]) > 0xff ? 2 : 1) : (cps[i] >= 0x10000 ? 2 : 1);
			if (used + w > per)
				break;
			used += w;
			i++;
		}
	}
	start[np] = ncp;
	/* the destination */
	uint8_t da[12];
	int nd = 0, intl = number[0] == '+';
	const char *num = number + intl;
	memset(da, 0xff, sizeof da);
	for (const char *p = num; *p && nd < 20; p++, nd++) {
		int x = *p == '*' ? 10 : *p == '#' ? 11 : *p - '0';
		if (nd & 1)
			da[nd / 2] = (da[nd / 2] & 0x0f) | x << 4;
		else
			da[nd / 2] = 0xf0 | x;
	}
	for (int k = 0; k < np; k++) {
		uint8_t *t = m->tpdu[k];
		int o = 0;
		int udh = np > 1;
		t[o++] = 0x01 | 0x10 | (udh ? 0x40 : 0);	/* SUBMIT, relative validity, UDHI */
		t[o++] = 0;					/* TP-MR: the modem's */
		t[o++] = nd;
		t[o++] = intl ? 0x91 : 0x81;
		memcpy(t + o, da, (nd + 1) / 2);
		o += (nd + 1) / 2;
		t[o++] = 0;					/* PID */
		t[o++] = gsm ? 0x00 : 0x08;			/* DCS */
		t[o++] = 0xaa;					/* 4 days */
		int udl_pos = o++;
		uint8_t hdr[6] = { 5, 0x00, 3, (uint8_t)ref, (uint8_t)np, (uint8_t)(k + 1) };
		if (gsm) {
			uint8_t sept[170];
			int ns = 0;
			for (int c = start[k]; c < start[k + 1]; c++) {
				int g = gsm7_code(cps[c]);
				if (g > 0xff) {
					sept[ns++] = 0x1b;
					sept[ns++] = g & 0x7f;
				} else
					sept[ns++] = g;
			}
			int fill = udh ? 7 : 0;		/* septets the header takes */
			uint8_t *ud = t + o;
			int bytes = ((fill + ns) * 7 + 7) / 8;
			memset(ud, 0, bytes);
			if (udh)
				memcpy(ud, hdr, 6);
			for (int s = 0; s < ns; s++) {
				int bit = (fill + s) * 7;
				ud[bit / 8] |= sept[s] << (bit % 8);
				if (bit % 8 > 1)
					ud[bit / 8 + 1] |= sept[s] >> (8 - bit % 8);
			}
			t[udl_pos] = fill + ns;
			o += bytes;
		} else {
			int u0 = o;
			if (udh) {
				memcpy(t + o, hdr, 6);
				o += 6;
			}
			for (int c = start[k]; c < start[k + 1]; c++) {
				unsigned cp = cps[c];
				if (cp >= 0x10000) {
					cp -= 0x10000;
					unsigned hi = 0xd800 + (cp >> 10), lo = 0xdc00 + (cp & 0x3ff);
					t[o++] = hi >> 8;
					t[o++] = hi & 0xff;
					t[o++] = lo >> 8;
					t[o++] = lo & 0xff;
				} else {
					t[o++] = cp >> 8;
					t[o++] = cp & 0xff;
				}
			}
			t[udl_pos] = o - u0;
		}
		m->tlen[k] = o;
	}
	m->nparts = np;
	return np;
}

static void sms_send_part(struct outmsg *m)
{
	int k = m->next;
	uint8_t d[4 + 12 + 176];
	int o = 0;
	d[o++] = 2;
	d[o++] = k + 1 < m->nparts ? 1 : 2;
	d[o++] = 0;
	d[o++] = smsc_len + m->tlen[k];
	memcpy(d + o, smsc_pdu, smsc_len);
	o += smsc_len;
	memcpy(d + o, m->tpdu[k], m->tlen[k]);
	o += m->tlen[k];
	send_frame(0, 0x04, 0x01, 0x01, d, o);
	m->next++;
	m->waiting = 1;
	m->taken = 0;
	m->deadline = now_ms() + SMS_PART_MS;
	say("sms send %u: part %d of %d, %d bytes", m->tag, k + 1, m->nparts, m->tlen[k]);
}

static void sms_send_done(int ok, unsigned code)
{
	if (!out_n)
		return;
	struct outmsg *m = out_q[0];
	if (ok && m->next < m->nparts) {
		sms_send_part(m);
		return;
	}
	if (ok)
		tell("sent %u ok %u", m->tag, m->mr);
	else
		tell("sent %u fail %u", m->tag, code);
	say("sms send %u: %s (code %#x)", m->tag, ok ? "sent" : "failed", code);
	free(m);
	memmove(out_q, out_q + 1, --out_n * sizeof out_q[0]);
	if (out_n)
		sms_send_part(out_q[0]);
}

static void sms_send(unsigned tag, const char *number, const char *text)
{
	struct outmsg *m = calloc(1, sizeof *m);
	if (!m || out_n == 8 || sms_encode(m, number, text) < 0) {
		free(m);
		tell("sent %u fail 0", tag);
		say("sms send %u: refused (queue full or too long)", tag);
		return;
	}
	m->tag = tag;
	out_q[out_n++] = m;
	if (out_n == 1)
		sms_send_part(m);
}

/* 04:01 RESP: format, u16 cause, TP-MR, ... (format 2 is read so whatever
   the frame's type, as the stock RIL does) */
static void sms_sent_resp(int port, int type, const uint8_t *d, int dl)
{
	if (!out_n || !out_q[0]->waiting) {
		say("ipc%d sms send: a result (type %d) with nothing waiting", port, type);
		return;
	}
	if (port != 0 || type != 2)
		say("ipc%d sms send %u: the result came as type %d", port, out_q[0]->tag, type);
	out_q[0]->waiting = 0;
	unsigned cause = dl >= 3 ? (unsigned)(d[1] | d[2] << 8) : 0xffff;
	if (dl >= 4)
		out_q[0]->mr = d[3];
	sms_send_done(cause == 0, cause);
}

/* ---- calls ---- */

/* the emergency numbers: the modem's list (02:16) and the standard ones */
static char ecc_digits[32][8];
static uint8_t ecc_cat[32];
static int ecc_n;
static char mcc[4];

static int ecc_category(const char *num)
{
	for (int i = 0; i < ecc_n; i++)
		if (!strcmp(num, ecc_digits[i]))
			return ecc_cat[i];
	if (!strcmp(num, "112") || !strcmp(num, "911"))
		return 0;
	return -1;
}

static void tell_ecc(void)
{
	char list[300] = "112,911";
	int o = strlen(list);
	for (int i = 0; i < ecc_n && o < (int)sizeof list - 10; i++)
		if (strcmp(ecc_digits[i], "112") && strcmp(ecc_digits[i], "911"))
			o += snprintf(list + o, sizeof list - o, ",%s", ecc_digits[i]);
	tell("ecc %s", list);
}

/*
 * CALL_ECC_LIST (02:16 NOTI), as the modem sends it: a 6-byte
 * field (the PLMN the list is for, never logged), the count, then
 * {category, length, digits} entries.
 */
static void ecc_list(const uint8_t *d, int dl)
{
	if (dl < 7)
		return;
	if (isdigit(d[0]) && isdigit(d[1]) && isdigit(d[2]) && memcmp(mcc, d, 3)) {
		memcpy(mcc, d, 3);
		mcc[3] = 0;
		tell("mcc %s", mcc);	/* the country, for number formats */
	}
	int n = d[6], o = 7, got = 0;
	char dig[32][8];
	uint8_t cat[32];
	for (int i = 0; i < n && got < 32 && o + 2 <= dl; i++) {
		int c = d[o], len = d[o + 1];
		o += 2;
		if (len < 1 || len > 7 || o + len > dl)
			break;
		int ok = 1;
		for (int k = 0; k < len; k++)
			if (!isdigit(d[o + k]))
				ok = 0;
		if (ok) {
			memset(dig[got], 0, sizeof dig[got]);
			memcpy(dig[got], d + o, len);
			cat[got++] = c;
		}
		o += len;
	}
	if (got != ecc_n || memcmp(dig, ecc_digits, sizeof dig[0] * got) || memcmp(cat, ecc_cat, got)) {
		memcpy(ecc_digits, dig, sizeof dig[0] * got);
		memcpy(ecc_cat, cat, got);
		ecc_n = got;
		say("emergency numbers from the modem: %d", ecc_n);
		tell_ecc();
	}
}

/* the call: one at a time (the apps handle one) */
static struct {
	int id;			/* the modem's call id, -1 unknown */
	int dir;		/* 1 in, 2 out */
	int status;		/* SIPC status */
	int was_active, local_hangup, announced, emergency, checked;
	long announce_due;	/* an incoming call is shown when its number is known, or then */
	char number[96];
} call = { .id = -1 };

/*
 * The voice to the other output while a13-speechd runs: told on its stdin;
 * it moves the AP's side only (the PCMs and the mixer, as MediaTek's HAL
 * does on a routing change) and the modem's speech stays on. Restarting
 * it (SPH_OFF, SPH_ON mid-call) silenced the call both ways and the call
 * then failed (2026-11-27). Only if it cannot be told (gone) is it
 * started again.
 */
static void speech_route(void)
{
	if (speech <= 0) {
		/* gone by itself mid-call (an error): the move brings it back */
		if (in_call && (call.dir == 2 || call.was_active)) {
			say("a13-speechd was gone: started again");
			speech_on();
		}
		return;
	}
	const char *l = speaker ? "speaker\n" : "earpiece\n";
	if (speech_cmd >= 0 && write(speech_cmd, l, strlen(l)) == (ssize_t)strlen(l))
		return;
	say("a13-speechd cannot be told (%s): started again", strerror(errno));
	speech_off();
	speech_on();
}

static void tell_call(const char *st, int reason)
{
	static const char h[] = "0123456789abcdef";
	char hex[200];
	int o = 0;
	for (const char *p = call.number; *p && o < 190; p++) {
		hex[o++] = h[(uint8_t)*p >> 4];
		hex[o++] = h[(uint8_t)*p & 15];
	}
	if (!o)
		hex[o++] = '-';
	hex[o] = 0;
	tell("call %d %s %s %d %s", call.id < 0 ? 0 : call.id, call.dir == 1 ? "in" : "out", st, reason, hex);
}

static const char *call_word(void)
{
	switch (call.status) {
	case 1: case 2: return call.dir == 1 ? "incoming" : "dialing";
	case 3: return "active";
	case 4: return "ended";
	case 5: return "alerting";
	}
	return call.dir == 1 ? "incoming" : "dialing";
}

static void call_reset(void)
{
	memset(&call, 0, sizeof call);
	call.id = -1;
	in_call = 0;
}

static void call_announce(void)
{
	if (call.announced)
		return;
	call.announced = 1;
	tell_call(call.dir == 1 ? "incoming" : call_word(), call.dir == 1 ? 2 : 1);
}

/* ---- radio power ---- */

static int rf_blocked;		/* the WWAN rfkill "modem" */
static int want_low;		/* low power asked for (a13-mm, Enable(false)) */
static int up;			/* the bring-up is done */
static int emergency_override;	/* radio on for an emergency call in airplane mode */
static char pending_dial[96];	/* an emergency number waiting for the radio */
static long pending_due;

/*
 * The state now, asked for. The modem reports the SIM, the registration and
 * the signal only when they change: after a restart of a13-ril (the modem
 * still registered) none of them would come. So after the bring-up, and a
 * moment after the radio comes on, a13-ril asks, as Samsung's RIL does:
 * 05:01 GET (the PIN status), 08:05 GET {ff, 02} (the voice registration:
 * any access technology, the CS domain) and 07:01 GET {01} (the signal
 * bars). Their answers (RESP) have the layout of the notices (NOTI) of the
 * same group and index (the stock RIL reads both alike). Asked again after
 * 10 s, 3 times at most, until a registration state came.
 */
static long query_due;
static int query_left;

static void state_query_soon(long ms)
{
	query_due = now_ms() + ms;
	query_left = 3;
}

static void state_query(void)
{
	static const uint8_t cs[2] = { 0xff, 0x02 }, rssi = 0x01;
	send_frame(0, 0x05, 0x01, 0x02, NULL, 0);
	send_frame(0, 0x08, 0x05, 0x02, cs, 2);
	send_frame(0, 0x07, 0x01, 0x02, &rssi, 1);
	say("asked the modem for the SIM, the registration and the signal");
}

static void radio_apply(void)
{
	int low = (rf_blocked || want_low) && !emergency_override;
	if (!up)
		return;
	if (low == !radio_on)
		return;
	static const uint8_t normal[2] = { 0x02, 0x02 }, lpm[2] = { 0x01, 0x00 };
	send_frame(0, 0x01, 0x07, 0x01, low ? lpm : normal, 2);	/* PWR_PHONE_STATE */
	radio_on = !low;
	if (low)
		query_due = 0;
	else
		state_query_soon(3000);
	say("radio %s%s", low ? "low power" : "on", rf_blocked && !low ? " (emergency call, airplane mode)" : "");
	tell("radio %s", low ? "low" : "on");
	inhibit_update();
}

/*
 * A call is over: the radio follows the switch again (an emergency call
 * kept it on in airplane mode, or airplane mode came on during the call)
 */
static void radio_after_call(void)
{
	emergency_override = 0;
	radio_apply();
}

/*
 * CALL_OUTGOING (02:01 EXEC), as the stock RIL sends it on the wire:
 * u16 call type (0x0100: voice; 0x0700: emergency, as the stock RIL dials
 * an emergency number), CLIR (0: the network's
 * default), the number's length, its type (0x21, or 0x11 when it starts
 * with '+'), the number (ASCII, 86 bytes), one more byte (the emergency
 * category; 0 for a voice call).
 */
static void dial(const char *num)
{
	uint8_t d[92];
	int n = strlen(num);
	for (int i = 0; i < n; i++)
		if (!(isdigit((unsigned char)num[i]) || (i == 0 && num[i] == '+') || num[i] == '*' ||
		      num[i] == '#')) {
			say("dial: not a number (%d characters)", n);
			return;
		}
	if (n < 1 || n > 82) {
		say("dial: %d characters", n);
		return;
	}
	if (in_call || speech > 0) {
		say("dial: a call is already on");
		return;
	}
	int cat = ecc_category(num);
	if (cat >= 0 && !radio_on) {
		/* airplane mode: the radio on for the emergency call, then dial */
		emergency_override = 1;
		radio_apply();
		snprintf(pending_dial, sizeof pending_dial, "%s", num);
		pending_due = now_ms() + 10000;
		say("dial: emergency number, the radio first");
		call_reset();
		in_call = 1;
		call.dir = 2;
		call.emergency = 1;
		snprintf(call.number, sizeof call.number, "%s", num);
		call_announce();
		state("dialing");
		return;
	}
	if (!radio_on) {
		say("dial: the radio is off (airplane mode)");
		call_reset();
		call.dir = 2;
		snprintf(call.number, sizeof call.number, "%s", num);
		tell_call("ended", 6);	/* ERROR */
		return;
	}
	memset(d, 0, sizeof d);
	d[0] = 0x00;
	d[1] = cat >= 0 ? 0x07 : 0x01;
	d[2] = 0;
	d[3] = n;
	d[4] = num[0] == '+' ? 0x11 : 0x21;
	memcpy(d + 5, num, n);
	d[91] = cat >= 0 ? (uint8_t)cat : 0;
	call_reset();
	in_call = 1;
	call.dir = 2;
	call.emergency = cat >= 0;
	snprintf(call.number, sizeof call.number, "%s", num);
	speech_on();		/* the ringing tone comes in band */
	send_frame(0, 0x02, 0x01, 0x01, d, sizeof d);
	say("dial: %d digits%s", n, cat >= 0 ? ", as an emergency call" : "");
	call_announce();
	state("dialing");
}

static void hangup(void)
{
	pending_dial[0] = 0;
	send_frame(0, 0x02, 0x03, 0x01, NULL, 0);	/* CALL_RELEASE, EXEC */
	say("hangup");
	/* the voice goes now; CALL_STATUS 4 follows (or nothing, if no call) */
	speech_off();
	if (in_call) {
		call.local_hangup = 1;
		call.status = 4;
		if (call.announced)
			tell_call("ended", 4);
	}
	call_reset();
	radio_after_call();
	state("idle");
	inhibit_update();
}

static void answer(void)
{
	if (!in_call || call.dir != 1) {
		say("answer: no incoming call");
		return;
	}
	speech_on();
	send_frame(0, 0x02, 0x04, 0x01, NULL, 0);	/* CALL_ANSWER, EXEC */
	say("answer");
}

/* DTMF: CALL_CONT_DTMF (02:08 SET) {1, digit} to start a tone, {2, 0} to stop */
static char dtmf_q[64];
static int dtmf_n, dtmf_on;
static long dtmf_due;

static void dtmf_tick(void)
{
	if (!dtmf_n || now_ms() < dtmf_due)
		return;
	if (!in_call || call.status != 3) {
		dtmf_n = 0;
		return;
	}
	if (!dtmf_on) {
		uint8_t s[2] = { 1, (uint8_t)dtmf_q[0] };
		send_frame(0, 0x02, 0x08, 0x03, s, 2);
		dtmf_on = 1;
		dtmf_due = now_ms() + 250;
	} else {
		static const uint8_t s[2] = { 2, 0 };
		send_frame(0, 0x02, 0x08, 0x03, s, 2);
		dtmf_on = 0;
		memmove(dtmf_q, dtmf_q + 1, --dtmf_n);
		dtmf_due = now_ms() + 100;
	}
}

static void dtmf(const char *digits)
{
	for (; *digits && dtmf_n < (int)sizeof dtmf_q; digits++)
		if (isdigit((unsigned char)*digits) || *digits == '*' || *digits == '#' ||
		    (*digits >= 'A' && *digits <= 'D'))
			dtmf_q[dtmf_n++] = *digits;
	if (!dtmf_on && dtmf_due < now_ms())
		dtmf_due = now_ms();
}

/* ---- blocked numbers ---- */

/*
 * The person's block list, ~/.config/a13/blocked-numbers of the user of
 * the active session on seat0 (A13_RIL_BLOCKED names another file: for
 * tests): one entry a line, "#" starts a comment; a number in any form
 * ("+7 999 123-45-67", "8 999 ...": the last 10 digits are compared when
 * both sides have 10 or more, else all the digits), or "hidden" for the
 * calls that come without a number. The person's apps write it (Calls,
 * Chatty; a13-block from a shell); a13-ril only reads it, at each incoming
 * call, as that user (setfsuid: what the user could not read is not read),
 * and only a regular file of that user's, not through a link, of at most
 * 64 KiB. A call from a number on it is declined at once (CALL_RELEASE, as
 * the red button does: the caller hears the line busy) and never shown to
 * the apps: no ring, no window, no line in the call log. The journal says
 * only that a blocked call was declined, never the number. No list, or
 * one that cannot be read, blocks nothing.
 */
#define BLOCK_FILE ".config/a13/blocked-numbers"

/* a number's digits as they are compared (see above) */
static int number_key(const char *n, char *out, size_t room)
{
	char d[96];
	int k = 0;
	for (; *n && k < (int)sizeof d - 1; n++)
		if (isdigit((unsigned char)*n))
			d[k++] = *n;
	d[k] = 0;
	const char *p = k > 10 ? d + k - 10 : d;
	snprintf(out, room, "%s", p);
	return (int)strlen(out);
}

/* the active seat0 user and their home (from /etc/passwd); 0 if none */
static int block_user(uid_t *uid, gid_t *gid, char *home, size_t room)
{
	FILE *f = fopen(RUN_DIR "/systemd/seats/seat0", "re");
	char l[512];
	long u = -1;
	if (!f)
		return 0;
	while (fgets(l, sizeof l, f))
		if (!strncmp(l, "ACTIVE_UID=", 11))
			u = strtol(l + 11, NULL, 10);
	fclose(f);
	if (u <= 0)
		return 0;
	f = fopen(ETC_DIR "/passwd", "re");
	if (!f)
		return 0;
	int found = 0;
	while (!found && fgets(l, sizeof l, f)) {
		char *fld[7] = { 0 }, *sp = l;
		int n = 0;
		for (char *c = l; n < 7; c++)
			if (*c == ':' || *c == '\n' || !*c) {
				int end = !*c || *c == '\n';
				*c = 0;
				fld[n++] = sp;
				sp = c + 1;
				if (end)
					break;
			}
		if (n >= 6 && strtol(fld[2], NULL, 10) == u && fld[5][0] == '/') {
			*uid = (uid_t)u;
			*gid = (gid_t)strtol(fld[3], NULL, 10);
			snprintf(home, room, "%s", fld[5]);
			found = 1;
		}
	}
	fclose(f);
	return found;
}

/* the list's text, read as its owner; NULL if there is none */
static char *block_list_read(void)
{
	char path[512];
	uid_t uid = 0;
	gid_t gid = 0;
	const char *env = getenv("A13_RIL_BLOCKED");
	if (env && *env)
		snprintf(path, sizeof path, "%s", env);
	else {
		char home[400];
		if (!block_user(&uid, &gid, home, sizeof home))
			return NULL;
		snprintf(path, sizeof path, "%s/" BLOCK_FILE, home);
	}
	if (uid) {
		setfsgid(gid);
		setfsuid(uid);
	}
	int fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
	int e = errno;
	if (uid) {
		setfsuid(0);
		setfsgid(0);
	}
	if (fd < 0) {
		if (e != ENOENT)
			say("block list: not read (%s)", strerror(e));
		return NULL;
	}
	struct stat st;
	char *b = NULL;
	if (fstat(fd, &st) == 0 && S_ISREG(st.st_mode) && (!uid || st.st_uid == uid) && st.st_size <= 65536) {
		b = malloc(st.st_size + 1);
		ssize_t n = b ? read(fd, b, st.st_size) : -1;
		if (n >= 0)
			b[n] = 0;
		else {
			free(b);
			b = NULL;
		}
	} else
		say("block list: not a small regular file of the user's: not read");
	close(fd);
	return b;
}

/* 1 if this number (empty: hidden) is on the list */
static int number_blocked(const char *number)
{
	char *list = block_list_read();
	if (!list)
		return 0;
	char key[16];
	int kl = number_key(number, key, sizeof key), hit = 0;
	char *save = NULL;	/* (strtok_r: the command loop may be in strtok) */
	for (char *l = strtok_r(list, "\n", &save); l && !hit; l = strtok_r(NULL, "\n", &save)) {
		char *hash = strchr(l, '#');
		if (hash)
			*hash = 0;
		while (isspace((unsigned char)*l))
			l++;
		char *e = l + strlen(l);
		while (e > l && isspace((unsigned char)e[-1]))
			*--e = 0;
		if (!*l)
			continue;
		if (!strcmp(l, "hidden")) {
			hit = !kl;
			continue;
		}
		char lk[16];
		if (kl && number_key(l, lk, sizeof lk) == kl && !strcmp(lk, key))
			hit = 1;
	}
	free(list);
	return hit;
}

/* an incoming call from a blocked number: declined, never shown; 1 if so */
static int call_block_check(void)
{
	if (call.checked || call.dir != 1)
		return 0;
	call.checked = 1;
	if (!number_blocked(call.number))
		return 0;
	say("call %d: %s is on the block list: declined%s", call.id,
	    call.number[0] ? "the number" : "a hidden number", call.announced ? " (it was shown already)" : "");
	hangup();
	return 1;
}

/*
 * CALL_LIST (02:06 RESP), as the modem sends it: the count, then per
 * call u16 call type, id, direction (1 outgoing, 2 incoming), state
 * (1 active, 2 held, 3 dialling, 4 alerting, 5 incoming, 6 waiting),
 * multiparty, the number's length, its type (0x10 set: international),
 * the number; region-dependent fields follow, so only the first call is
 * read for sure.
 */
static void call_list(const uint8_t *d, int dl)
{
	if (dl < 1 || d[0] == 0 || dl < 9)
		return;
	const uint8_t *e = d + 1;
	int id = e[2], dir = e[3] == 1 ? 2 : 1, len = e[6], ton = e[7];
	if (9 + len > dl)
		len = dl - 9 > 0 ? dl - 9 : 0;
	if (!in_call)
		return;
	if (call.id < 0)
		call.id = id;
	if (call.dir == 1 && dir == 1 && !call.number[0] && len > 0) {
		int o = 0;
		if ((ton & 0x70) == 0x10 && e[8] != '+')
			call.number[o++] = '+';
		for (int k = 0; k < len && o < (int)sizeof call.number - 1; k++)
			if (isdigit(e[8 + k]) || e[8 + k] == '+' || e[8 + k] == '*' || e[8 + k] == '#')
				call.number[o++] = e[8 + k];
		call.number[o] = 0;
	}
	say("call %d: listed, %s, number %d digits", id, dir == 1 ? "incoming" : "outgoing", (int)strlen(call.number));
	if (call.dir == 1 && !call_block_check())
		call_announce();
}

static void call_status(const uint8_t *d, int dl)
{
	int id = d[2], st = d[3];
	say("call %d: status %d", id, st);
	if (st == 4 && dl >= 6)
		say("call %d: released, cause type %d, cause %d", id, d[4], d[5]);
	if (!in_call && st != 4) {
		/* a call we did not see start (a13-ril restarted): follow it */
		call_reset();
		in_call = 1;
		call.dir = st == 1 || st == 5 ? 2 : 1;
	}
	if (!in_call)
		return;
	call.id = id;
	call.status = st;
	if (st == 3) {
		call.was_active = 1;
		speech_on();
		state("active");
		call_announce();
		tell_call("active", call.dir == 1 ? 3 : 1);
	} else if (st == 4) {
		int reason = call.local_hangup || call.was_active || call.dir == 1 ? 4 : 5;
		speech_off();
		if (call.announced)
			tell_call("ended", reason);
		call_reset();
		radio_after_call();
		state("idle");
		dtmf_n = 0;
	} else if (st == 5) {
		call_announce();
		tell_call("alerting", 1);
	} else if ((st == 1 || st == 2) && call.dir == 2) {
		call_announce();
		tell_call("dialing", 1);
		state("dialing");
	}
	inhibit_update();
}

/* ---- the time from the cell network (NITZ) ---- */

/*
 * MISC_TIME_INFO (0a:05 NOTI), sent by the modem when the network gives
 * its time, after an attach (run 12 on mainline, 2026-11-26, and 4.19's
 * ipc-call2.txt): two flag bytes, then the year since 2000, the month,
 * day, hour, minute and second in UTC (binary, not BCD, and not the local
 * time), the network's zone in signed quarter hours (0x04: +01:00, 0xf0:
 * -04:00), the daylight saving hours (0xff: none given), two more bytes
 * and the PLMN as text (as "00101#", the test network; never logged).
 *
 * The system clock is set from it only while NTP has not synchronized the
 * clock: the kernel's STA_UNSYNC, which timesyncd clears at each sync and
 * the kernel sets again by itself some 9 hours after NTP's last word (its
 * error estimate grows by 0.5 ms a second up to 16 s). NTP over Wi-Fi is
 * the better clock and keeps it while it is there. A difference under 2 s
 * is left alone (NITZ has whole seconds); a time older than the last one
 * taken (a report the modem kept) is not taken. When the clock is set, the
 * RTC is set too, so that the time survives a reboot without Wi-Fi (the
 * kernel writes the RTC by itself only while NTP keeps the clock). Every
 * step is logged with its source.
 */
static int clock_synced_real(void)
{
	struct timex tx = { 0 };
	int r = adjtimex(&tx);
	return r >= 0 && r != TIME_ERROR && !(tx.status & STA_UNSYNC);
}

static int clock_set_real(const struct timespec *ts)
{
	return clock_settime(CLOCK_REALTIME, ts);
}

static int rtc_set_real(time_t t)
{
	struct tm tm;
	if (!gmtime_r(&t, &tm))
		return -1;
	int fd = open(DEV_DIR "/rtc0", O_RDONLY | O_CLOEXEC);
	if (fd < 0)
		return -1;
	struct rtc_time rt = { .tm_sec = tm.tm_sec, .tm_min = tm.tm_min, .tm_hour = tm.tm_hour,
			       .tm_mday = tm.tm_mday, .tm_mon = tm.tm_mon, .tm_year = tm.tm_year };
	int r = ioctl(fd, RTC_SET_TIME, &rt);
	int e = errno;
	close(fd);
	errno = e;
	return r;
}

/* (the test replaces these: a PC's clock is not set) */
static int (*clock_synced)(void) = clock_synced_real;
static int (*clock_set)(const struct timespec *) = clock_set_real;
static int (*rtc_set)(time_t) = rtc_set_real;

static time_t nitz_last;	/* the last network time taken, and when (CLOCK_MONOTONIC, ms) */
static long nitz_last_ms;

static void nitz(const uint8_t *d, int dl)
{
	if (dl < 9) {
		say("time: a network time report of %d bytes: not read", dl);
		return;
	}
	int y = d[2], mo = d[3], da = d[4], h = d[5], mi = d[6], s = d[7], q = (int8_t)d[8];
	if (y < 24 || y > 99 || mo < 1 || mo > 12 || da < 1 || da > 31 || h > 23 || mi > 59 || s > 60 ||
	    q < -48 || q > 56) {
		say("time: the network's time does not read as a date (%02x %02x %02x %02x %02x %02x %02x): not taken",
		    d[2], d[3], d[4], d[5], d[6], d[7], d[8]);
		return;
	}
	struct tm tm = { .tm_year = 100 + y, .tm_mon = mo - 1, .tm_mday = da, .tm_hour = h, .tm_min = mi,
			 .tm_sec = s > 59 ? 59 : s };
	time_t t = timegm(&tm);
	struct timespec now;
	clock_gettime(CLOCK_REALTIME, &now);
	double off = (double)(t - now.tv_sec) + 0.5 - now.tv_nsec / 1e9;	/* the network's minus ours */
	int aq = q < 0 ? -q : q;
	struct tm lt;
	localtime_r(&now.tv_sec, &lt);
	long zone = lt.tm_gmtoff / 60, nzone = q * 15L;
	char zl[48] = "";
	if (zone != nzone)
		snprintf(zl, sizeof zl, " (the phone's %c%02ld:%02ld)", zone < 0 ? '-' : '+', labs(zone) / 60,
			 labs(zone) % 60);
	say("time: the cell network's (NITZ) 20%02d-%02d-%02d %02d:%02d:%02d UTC, zone %c%02d:%02d%s; "
	    "the clock is %+.1f s from it",
	    y, mo, da, h, mi, s, q < 0 ? '-' : '+', aq / 4, aq % 4 * 15, zl, off);
	long mono = now_ms();
	if (nitz_last && t < nitz_last + (mono - nitz_last_ms) / 1000 - 60) {
		say("time: older than the network time taken before: not taken");
		return;
	}
	if (clock_synced()) {
		say("time: NTP keeps the clock (synchronized): left to it");
		return;
	}
	nitz_last = t;
	nitz_last_ms = mono;
	if (off > -2 && off < 2) {
		say("time: the clock agrees with the network");
		return;
	}
	struct timespec ts = { .tv_sec = t, .tv_nsec = 500000000 };
	if (clock_set(&ts) < 0) {
		say("time: the clock not set: %s", strerror(errno));
		return;
	}
	say("time: the clock set from the cell network (NITZ), %+.0f s; NTP has not synchronized it", off);
	if (rtc_set(t) < 0)
		say("time: the RTC not set: %s", strerror(errno));
	else
		say("time: the RTC set from it too");
}

/* ---- the network, the SIM, the signal (for a13-mm) ---- */

static char cur_sim[12] = "init", cur_reg[12] = "unknown", cur_act[8] = "none";
static int cur_signal = -1;

static void sim_status(const uint8_t *d, int dl)
{
	if (dl < 1)
		return;
	const char *s;
	switch (d[0]) {
	case 0x00: case 0x82: case 0x83: s = "ready"; break;
	case 0x80: s = "absent"; break;
	case 0x81: s = "error"; break;
	case 0x01: case 0x03: case 0x04: case 0x05: case 0x06: case 0x07: case 0x08: s = "locked"; break;
	default: s = "init";
	}
	if (strcmp(s, cur_sim)) {
		snprintf(cur_sim, sizeof cur_sim, "%s", s);
		say("sim %s (status %#x)", s, d[0]);
		tell("sim %s", s);
	}
}

/* NET_REGIST (08:05): access technology, domain (2 CS, 3 PS), status, ... */
static void net_regist(const uint8_t *d, int dl)
{
	if (dl < 3 || d[1] != 2)
		return;
	const char *reg, *act;
	switch (d[2]) {
	case 1: reg = "idle"; break;
	case 2: reg = "home"; break;
	case 3: reg = "searching"; break;
	case 4: reg = "denied"; break;	/* emergency calls only */
	case 6: reg = "roaming"; break;
	default: reg = "unknown";
	}
	switch (d[0]) {
	case 0x21: act = "lte"; break;
	case 0x01: case 0x02: case 0x03: act = "gsm"; break;
	case 0xff: act = "none"; break;
	default: act = "umts";
	}
	query_left = 0;		/* a registration state came: no more asking */
	query_due = 0;
	if (strcmp(reg, cur_reg) || strcmp(act, cur_act)) {
		snprintf(cur_reg, sizeof cur_reg, "%s", reg);
		snprintf(cur_act, sizeof cur_act, "%s", act);
		say("network: %s (%s)", reg, act);
		tell("reg %s %s", reg, act);
	}
	if (pending_dial[0] && (d[2] == 2 || d[2] == 4 || d[2] == 6))
		pending_due = now_ms() + 500;	/* camped: dial in a moment */
}

/* the signal: 07:06 byte 0 is -dBm (RSRP on LTE, RSCP on 3G), else the bars of 07:01 */
static void signal_q(int q)
{
	if (q < 0)
		q = 0;
	if (q > 100)
		q = 100;
	if (cur_signal < 0 || abs(q - cur_signal) >= 5) {
		cur_signal = q;
		tell("signal %d", q);
	}
}

/* ---- the clients (a13-mm) ---- */

#define NCLIENTS 4
static int lsock = -1, clients[NCLIENTS] = { -1, -1, -1, -1 };
static char cbuf[NCLIENTS][40000];
static size_t clen[NCLIENTS];
static int epfd = -1;
static uid_t mm_uid = (uid_t)-1;

static int client_count(void)
{
	int n = 0;
	for (int i = 0; i < NCLIENTS; i++)
		n += clients[i] >= 0;
	return n;
}

static void tell(const char *fmt, ...)
{
	char stackbuf[1024], *line = stackbuf;
	va_list a;
	va_start(a, fmt);
	int n = vsnprintf(stackbuf, sizeof stackbuf - 1, fmt, a);
	va_end(a);
	if (n < 0)
		return;
	if (n >= (int)sizeof stackbuf - 1) {
		line = malloc(n + 2);
		if (!line)
			return;
		va_start(a, fmt);
		vsnprintf(line, n + 1, fmt, a);
		va_end(a);
	}
	line[n++] = '\n';
	for (int i = 0; i < NCLIENTS; i++)
		if (clients[i] >= 0 && send(clients[i], line, n, MSG_NOSIGNAL | MSG_DONTWAIT) != n) {
			say("client %d: cannot write (%s): dropped", i, strerror(errno));
			close(clients[i]);
			clients[i] = -1;
		}
	if (line != stackbuf)
		free(line);
}

static void command(char *c);

static size_t hexdec(const char *in, char *out, size_t room)
{
	size_t o = 0;
	if (!strcmp(in, "-")) {
		out[0] = 0;
		return 0;
	}
	for (; in[0] && in[1] && o + 1 < room; in += 2) {
		int a = isdigit((unsigned char)in[0]) ? in[0] - '0' : (in[0] | 32) - 'a' + 10;
		int b = isdigit((unsigned char)in[1]) ? in[1] - '0' : (in[1] | 32) - 'a' + 10;
		if (a < 0 || a > 15 || b < 0 || b > 15)
			break;
		out[o++] = a << 4 | b;
	}
	out[o] = 0;
	return o;
}

static void sync_client(void)
{
	tell("hello 1");
	tell("radio %s", !up ? "starting" : radio_on ? "on" : "low");
	tell("sim %s", cur_sim);
	tell("reg %s %s", cur_reg, cur_act);
	if (cur_signal >= 0)
		tell("signal %d", cur_signal);
	if (mcc[0])
		tell("mcc %s", mcc);
	tell_ecc();
	tell("route %s", speaker ? "speaker" : "earpiece");
	tell("mute %d", muted);
	if (in_call && call.announced)
		tell_call(call_word(), call.dir == 1 ? 2 : 1);
	sms_tell(1);
}

/* a line from a13-mm */
static void client_line(char *l)
{
	char *f[5] = { 0 };
	int nf = 0;
	for (char *t = strtok(l, " "); t && nf < 5; t = strtok(NULL, " "))
		f[nf++] = t;
	if (!nf)
		return;
	if (!strcmp(f[0], "sync"))
		sync_client();
	else if (!strcmp(f[0], "dial") && nf > 1) {
		char num[96];
		hexdec(f[1], num, sizeof num);
		dial(num);
	} else if (!strcmp(f[0], "answer"))
		answer();
	else if (!strcmp(f[0], "hangup"))
		hangup();
	else if (!strcmp(f[0], "dtmf") && nf > 1)
		dtmf(f[1]);
	else if (!strcmp(f[0], "route") && nf > 1) {
		char c[16];
		snprintf(c, sizeof c, "%s", strcmp(f[1], "speaker") ? "earpiece" : "speaker");
		command(c);
	} else if (!strcmp(f[0], "mute") && nf > 1) {
		char c[16];
		snprintf(c, sizeof c, "%s", atoi(f[1]) ? "mute" : "unmute");
		command(c);
	} else if (!strcmp(f[0], "power") && nf > 1) {
		want_low = strcmp(f[1], "on") != 0;
		if (!want_low && rf_blocked)
			say("power on asked for, but airplane mode (rfkill) is on");
		radio_apply();
		tell("radio %s", !up ? "starting" : radio_on ? "on" : "low");
	} else if (!strcmp(f[0], "send") && nf > 3) {
		char num[96];
		char *text = malloc(strlen(f[3]) / 2 + 2);
		hexdec(f[2], num, sizeof num);
		if (text) {
			hexdec(f[3], text, strlen(f[3]) / 2 + 2);
			sms_send(strtoul(f[1], NULL, 10), num, text);
			free(text);
		}
	} else if (!strcmp(f[0], "delete") && nf > 1)
		sms_delete(strtoul(f[1], NULL, 10));
	else if (!strcmp(f[0], "screen") && nf > 1) {
		uint8_t on = atoi(f[1]) != 0;
		send_frame(0, 0x0a, 0x0f, 0x05, &on, 1);	/* MISC_SET_SCREEN_STATE, EVENT */
		say("screen %s (told the modem)", on ? "on" : "off");
	} else
		say("client: unknown command '%s'", f[0]);
}

static void client_accept(void)
{
	int s = accept4(lsock, NULL, NULL, SOCK_CLOEXEC | SOCK_NONBLOCK);
	if (s < 0)
		return;
	struct ucred cr;
	socklen_t cl = sizeof cr;
	if (getsockopt(s, SOL_SOCKET, SO_PEERCRED, &cr, &cl) < 0 || (cr.uid != 0 && cr.uid != mm_uid)) {
		say("client: uid %d refused", cl ? (int)cr.uid : -1);
		close(s);
		return;
	}
	for (int i = 0; i < NCLIENTS; i++)
		if (clients[i] < 0) {
			clients[i] = s;
			clen[i] = 0;
			struct epoll_event ev = { .events = EPOLLIN, .data.u32 = 100 + i };
			epoll_ctl(epfd, EPOLL_CTL_ADD, s, &ev);
			say("client %d: connected (uid %d)", i, (int)cr.uid);
			return;
		}
	close(s);
}

static void client_read(int i)
{
	ssize_t k = recv(clients[i], cbuf[i] + clen[i], sizeof cbuf[i] - 1 - clen[i], MSG_DONTWAIT);
	if (k == 0 || (k < 0 && errno != EAGAIN && errno != EINTR)) {
		say("client %d: gone", i);
		close(clients[i]);
		clients[i] = -1;
		return;
	}
	if (k < 0)
		return;
	clen[i] += k;
	char *nl;
	while (clients[i] >= 0 && (nl = memchr(cbuf[i], '\n', clen[i]))) {
		*nl = 0;
		client_line(cbuf[i]);
		size_t used = nl + 1 - cbuf[i];
		memmove(cbuf[i], nl + 1, clen[i] - used);
		clen[i] -= used;
	}
	if (clen[i] >= sizeof cbuf[i] - 1)
		clen[i] = 0;	/* too long: dropped */
}

/*
 * The id of NAME in an /etc/passwd or /etc/group file (the third field),
 * -1 if it is not there. Read here instead of getpwnam()/getgrnam(): this
 * program is linked statically, and glibc's NSS modules cannot be loaded
 * into a static binary safely. sysusers.d writes a13-mm into these files.
 */
static long etc_id(const char *file, const char *name)
{
	FILE *f = fopen(file, "re");
	char l[512];
	size_t nl = strlen(name);
	long id = -1;
	if (!f)
		return -1;
	while (fgets(l, sizeof l, f)) {
		if (strncmp(l, name, nl) || l[nl] != ':')
			continue;
		char *p = strchr(l + nl + 1, ':');	/* past the password field */
		char *end;
		if (!p || !isdigit((unsigned char)p[1]))
			break;
		errno = 0;
		long v = strtol(p + 1, &end, 10);
		if (!errno && *end == ':' && v >= 0 && v < 0x7fffffff)
			id = v;
		break;
	}
	fclose(f);
	return id;
}

static void server_open(void)
{
	long uid = etc_id(ETC_DIR "/passwd", "a13-mm"), gid = etc_id(ETC_DIR "/group", "a13-mm");
	if (uid > 0)
		mm_uid = (uid_t)uid;
	mkdir(SOCK_DIR, 0750);
	if (gid > 0)
		if (chown(SOCK_DIR, 0, (gid_t)gid)) {}
	chmod(SOCK_DIR, gid > 0 ? 0750 : 0700);
	unlink(SOCK_PATH);
	lsock = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
	struct sockaddr_un a = { .sun_family = AF_UNIX };
	snprintf(a.sun_path, sizeof a.sun_path, "%s", SOCK_PATH);
	if (lsock < 0 || bind(lsock, (struct sockaddr *)&a, sizeof a) < 0 || listen(lsock, 4) < 0) {
		say("%s: %s", SOCK_PATH, strerror(errno));
		if (lsock >= 0)
			close(lsock);
		lsock = -1;
		return;
	}
	if (gid > 0)
		if (chown(SOCK_PATH, 0, (gid_t)gid)) {}
	chmod(SOCK_PATH, gid > 0 ? 0660 : 0600);
	struct epoll_event ev = { .events = EPOLLIN, .data.u32 = 3 };
	epoll_ctl(epfd, EPOLL_CTL_ADD, lsock, &ev);
	say("a13-mm's socket %s%s", SOCK_PATH, uid > 0 && gid > 0 ? "" : " (no user or group a13-mm: root only)");
}

/* ---- airplane mode: the WWAN rfkill ---- */

static int rfkill = -1;
static int rf_idx = -1;

struct rfkill_ev {
	uint32_t idx;
	uint8_t type, op, soft, hard;
};

static int rf_is_modem(uint32_t idx)
{
	char p[160], name[32] = "";
	snprintf(p, sizeof p, SYS_DIR "/class/rfkill/rfkill%u/name", idx);
	FILE *f = fopen(p, "r");
	if (f) {
		if (!fgets(name, sizeof name, f))
			name[0] = 0;
		fclose(f);
	}
	name[strcspn(name, "\n")] = 0;
	return !strcmp(name, "modem");
}

static void rfkill_read(void)
{
	uint8_t b[64];
	ssize_t n;
	while ((n = read(rfkill, b, sizeof b)) >= 8) {
		struct rfkill_ev e;
		memcpy(&e, b, 8);
		if (e.type != 5 /* WWAN */)
			continue;
		if (e.op == 1 /* DEL */ && (int)e.idx == rf_idx) {
			rf_idx = -1;
			continue;
		}
		if (e.op == 0 /* ADD */ || e.op == 2 /* CHANGE */) {
			if (rf_idx < 0 && rf_is_modem(e.idx))
				rf_idx = e.idx;
			if ((int)e.idx != rf_idx)
				continue;
			int blocked = e.soft || e.hard;
			if (blocked != rf_blocked) {
				rf_blocked = blocked;
				say("airplane mode %s (rfkill)", blocked ? "on" : "off");
				if (!blocked)
					want_low = 0;
				if (!(blocked && in_call && call.emergency))
					radio_apply();
			}
		}
	}
}

static void rfkill_open(void)
{
	rfkill = open(DEV_DIR "/rfkill", O_RDONLY | O_NONBLOCK | O_CLOEXEC);
	if (rfkill < 0) {
		say("/dev/rfkill: %s (no airplane mode)", strerror(errno));
		return;
	}
	rfkill_read();		/* the ADD events: the state now */
	struct epoll_event ev = { .events = EPOLLIN, .data.u32 = 4 };
	epoll_ctl(epfd, EPOLL_CTL_ADD, rfkill, &ev);
	say("rfkill: %s%s", rf_idx >= 0 ? "the modem's switch found" : "no \"modem\" switch yet",
	    rf_blocked ? ", blocked: the radio stays in low power" : "");
}

/* ---- frames from the modem ---- */

static void on_frame(int port, const uint8_t *b, int len)
{
	uint8_t group = b[4], index = b[5], type = b[6];
	const uint8_t *d = b + 7;
	int dl = len - 7;
	if (verbose) {
		char hex[3 * 24 + 1] = "";
		for (int i = 0; i < dl && i < 24; i++)
			snprintf(hex + 3 * i, 4, byte_safe(group, index, i) ? " %02x" : " **", d[i]);
		say("ipc%d < %02x%02x type %d len %d:%s", port, group, index, type, len, hex);
	} else if (out_n && out_q[0]->waiting && !(group == 0x0b && index == 0x0d))
		/* what the modem says while a part waits: headers only, no data */
		say("ipc%d sms send %u: frame %02x%02x type %d, %d bytes", port, out_q[0]->tag, group, index, type, dl);
	if (group == 0x0b && index == 0x0d)
		log_mqa(port, d, dl);
	else if (group == 0x0b && index == 0x05)
		log_screen(port, d, dl);
	else if (group == 0x0a && index == 0x03 && type == 0x02)
		check_imei(d, dl);
	else if (group == 0x08 && index == 0x3d)
		log_attach(port, d, dl);
	else if (port == 0 && group == 0x04 && index == 0x07 && type == 0x03) {
		/* SMS device ready: answered as the stock RIL does, SIM 1 */
		static int answered;
		if (!answered) {
			answered = 1;
			send_frame(port, 0x04, 0x07, 0x03, NULL, 0);
			send_frame(port, 0x04, 0x0a, 0x02, NULL, 0);	/* the SMS centre */
			say("ipc%d sms: device ready answered", port);
		}
	} else if (group == 0x04 && index == 0x02 && type == 0x03)
		sms_incoming(port, d, dl);
	else if (port == 0 && group == 0x04 && index == 0x0a && type == 0x02) {
		/* SMS centre: {length, TOA, BCD digits} */
		if (dl >= 13 && d[0] >= 2 && d[0] <= 11) {
			memcpy(smsc_pdu, d, d[0] + 1);
			smsc_len = d[0] + 1;
			say("sms: the SMS centre known (%d digits)", (d[0] - 1) * 2);
		} else
			say("sms: no SMS centre from the modem: the SIM's is used");
	} else if (group == 0x04 && index == 0x01)
		sms_sent_resp(port, type, d, dl);
	else if (port == 0 && group == 0x05 && index == 0x01 && (type == 0x03 || type == 0x02))
		sim_status(d, dl);	/* the notice, or the answer to state_query() */
	else if (port == 0 && group == 0x08 && index == 0x05)
		net_regist(d, dl);
	else if (port == 0 && group == 0x07 && index == 0x06 && dl >= 1) {
		if (d[0] > 0x2c && d[0] < 0x8c)
			signal_q((140 - d[0]) * 100 / 96);
	} else if (port == 0 && group == 0x07 && index == 0x01 && dl >= 2 && cur_signal < 0)
		signal_q(d[1] * 25);
	else if (port == 0 && group == 0x02 && index == 0x16 && type == 0x03)
		ecc_list(d, dl);
	else if (port == 0 && group == 0x0a && index == 0x05 && type == 0x03)
		nitz(d, dl);
	else if (group == 0x80 && index == 0x01 && dl >= 5) {
		/* GEN_RESP: group, index, type, u16 code (0x8000: done) */
		int code = d[3] | d[4] << 8;
		if (code != 0x8000)
			say("ipc%d %02x%02x type %d: refused, code %#x", port, d[0], d[1], d[2], code);
		if (port == 0 && d[0] == 0x02 && d[1] == 0x01 && code != 0x8000) {
			speech_off();
			if (call.announced)
				tell_call("ended", 6);
			call_reset();
			radio_after_call();
			state("idle");
			inhibit_update();
		}
		if (d[0] == 0x04 && d[1] == 0x01 && out_n && out_q[0]->waiting) {
			if (code != 0x8000) {
				out_q[0]->waiting = 0;
				sms_send_done(0, code);
			} else if (!out_q[0]->taken) {
				out_q[0]->taken = 1;
				say("ipc%d sms send %u: the modem took part %d", port, out_q[0]->tag, out_q[0]->next);
			}
		}
	}
	if (port != 0 || group != 0x02)
		return;
	if (index == 0x02) {		/* CALL_INCOMING: the call list has the rest */
		if (in_call && call.dir == 2) {
			say("call: incoming while dialling: left to the network");
			return;
		}
		if (!in_call) {
			call_reset();
			in_call = 1;
			call.dir = 1;
			call.announce_due = now_ms() + 1000;
		}
		say("call: incoming");
		state("incoming");
		inhibit_update();
		send_frame(0, 0x02, 0x06, 0x02, NULL, 0);	/* CALL_LIST, GET */
	} else if (index == 0x06 && type == 0x02)
		call_list(d, dl);
	else if (index == 0x05 && dl >= 4)
		call_status(d, dl);
}

static void command(char *c)
{
	c[strcspn(c, "\r\n")] = 0;
	if (!strcmp(c, "answer"))
		answer();
	else if (!strcmp(c, "hangup"))
		hangup();
	else if (!strncmp(c, "dial ", 5))
		dial(c + 5);		/* never logged */
	else if (!strcmp(c, "speaker") || !strcmp(c, "earpiece")) {
		int want = c[0] == 's';
		if (want != speaker) {
			speaker = want;
			speech_route();	/* the voice moves, the call's speech stays on */
		}
		say("voice to the %s", speaker ? "loudspeaker" : "earpiece");
		tell("route %s", speaker ? "speaker" : "earpiece");
	} else if (!strcmp(c, "mute") || !strcmp(c, "unmute")) {
		muted = c[0] == 'm';
		if (speech > 0)
			kill(speech, muted ? SIGUSR1 : SIGUSR2);
		say("microphone %s", muted ? "muted" : "on");
		tell("mute %d", muted);
	} else if (!strcmp(c, "imei")) {
		static const uint8_t imei = 0x01;
		send_frame(0, 0x0a, 0x03, 0x02, &imei, 1);	/* MISC_ME_SN, GET */
	} else if (!strncmp(c, "svc ", 4)) {
		/*
		 * SVC_ENTER, SET: mode, sub-type, and 0x10 with mode 1 (as
		 * Samsung's RIL builds it); SVC_END, SET: mode
		 */
		unsigned m, x;
		char name[16];
		int secs = 0;
		if (sscanf(c + 4, "%15[a-z] %d", name, &secs) >= 1 && strcmp(name, "end")) {
			svc_walk_start(name, secs);
			return;
		}
		if (sscanf(c + 4, "end %u", &m) == 1) {
			if (walk && m == 1) {
				svc_walk_stop("ended by command");
				return;
			}
			uint8_t e = m;
			send_frame(0, 0x0b, 0x02, 0x03, &e, 1);
		} else if (sscanf(c + 4, "%u %u", &m, &x) == 2) {
			uint8_t e[3] = { m, m == 1 ? x : 0, m == 1 ? 0x10 : 0 };
			send_frame(0, 0x0b, 0x01, 0x03, e, 3);
		} else
			say("svc MODE SUB | svc end MODE | svc nas|rej|basic|as [SECONDS]");
	} else if (!strncmp(c, "raw ", 4)) {	/* raw [1:]GG:II:TT[:HEX], for debugging */
		const char *r = c + 4;
		int port = 0;
		if (r[0] == '1' && r[1] == ':') {
			port = 1;
			r += 2;
		}
		unsigned g, x, t;
		int used = 0;
		uint8_t d[48];
		int n = 0;
		if (sscanf(r, "%x:%x:%x%n", &g, &x, &t, &used) != 3) {
			say("raw: [1:]GG:II:TT[:HEX]");
			return;
		}
		r += used;
		if (*r == ':')
			r++;
		for (; r[0] && r[1] && n < (int)sizeof d; r += 2) {
			char h[3] = { r[0], r[1], 0 };
			d[n++] = (uint8_t)strtol(h, NULL, 16);
		}
		send_frame(port, (uint8_t)g, (uint8_t)x, (uint8_t)t, d, n);
	} else if (c[0])
		say("unknown command '%.*s'", (int)strcspn(c, " "), c);	/* the first word only */
}

/* what one read() of a port gave: whole frames (the driver hands them out whole) */
static void ipc_data(int port, const uint8_t *b, int r)
{
	for (int off = 0; off + 7 <= r;) {
		int len = b[off] | b[off + 1] << 8;
		if (len < 7 || off + len > r) {
			say("ipc%d: a broken frame (%d of %d bytes left): dropped", port, r - off, len);
			break;
		}
		on_frame(port, b + off, len);
		off += len;
	}
}

/* the loop's timed work */
static void timers(long now)
{
	/* an incoming call whose number did not come: shown without it */
	if (in_call && call.dir == 1 && !call.announced && call.announce_due && now >= call.announce_due)
		call_announce();
	/* an emergency number waiting for the radio */
	if (pending_dial[0] && now >= pending_due) {
		char num[96];
		snprintf(num, sizeof num, "%s", pending_dial);
		pending_dial[0] = 0;
		in_call = 0;
		dial(num);
	}
	/* an SMS whose answer never came */
	if (out_n && out_q[0]->waiting && now > out_q[0]->deadline) {
		/* neither refused nor failed: sent, as far as anyone can tell */
		out_q[0]->waiting = 0;
		say("sms send %u: part %d: no result from the modem in %d s (%s), taken as sent", out_q[0]->tag,
		    out_q[0]->next, SMS_PART_MS / 1000, out_q[0]->taken ? "it took the frame" : "no word from it at all");
		sms_send_done(1, 0);
	}
	dtmf_tick();
	/* the SIM, the registration and the signal: asked for */
	if (query_due && now >= query_due) {
		state_query();
		query_due = --query_left > 0 ? now + 10000 : 0;
	}
	/* incomplete concatenated messages: shown after an hour */
	static long last_sms_check;
	if (now - last_sms_check > 60000) {
		last_sms_check = now;
		sms_tell(0);
	}
	if (hold_until && now >= hold_until) {
		hold_until = 0;
		inhibit_update();
	}
}

static void on_term(int s)
{
	(void)s;
	speech_off();
	inhibit_stop();
	unlink(STATE);
	unlink(SOCK_PATH);
	_exit(0);
}

int main(int argc, char **argv)
{
	if (argc > 1 && !strcmp(argv[1], "-v"))
		verbose = 1;
	setvbuf(stderr, NULL, _IOLBF, 0);
	signal(SIGTERM, on_term);
	signal(SIGINT, on_term);
	signal(SIGPIPE, SIG_IGN);
	const char *hold = getenv("A13_RIL_HOLD");
	hold_radio = !hold || strcmp(hold, "call");
	srand(time(NULL) ^ getpid());
	state("off");
	/* a13-speechd next to this program (a test copy in /run), else installed */
	char self[256];
	ssize_t sl = readlink("/proc/self/exe", self, sizeof self - 1);
	if (sl > 0) {
		self[sl] = 0;
		char *slash = strrchr(self, '/');
		if (slash) {
			snprintf(slash + 1, sizeof self - (slash + 1 - self), "a13-speechd");
			if (!access(self, X_OK))
				snprintf(speechd, sizeof speechd, "%s", self);
		}
	}
	say("voice by %s; sleep held %s", speechd, hold_radio ? "while the radio is on" : "for calls only");

	epfd = epoll_create1(EPOLL_CLOEXEC);
	sms_load();
	server_open();
	rfkill_open();
	mkfifo(CMD_FIFO, 0600);
	chmod(CMD_FIFO, 0600);
	int cmd = open(CMD_FIFO, O_RDWR | O_NONBLOCK | O_CLOEXEC);	/* RDWR: no EOF */
	if (cmd >= 0) {
		struct epoll_event ev = { .events = EPOLLIN, .data.u32 = 2 };
		epoll_ctl(epfd, EPOLL_CTL_ADD, cmd, &ev);
	}

	/* the bring-up, as Samsung's RIL: each step a moment after the last */
	static const uint8_t ver = 0xff, on = 1, off = 0, normal[2] = { 0x02, 0x02 }, lpm[2] = { 0x01, 0x00 },
			     unblock = 0;
	struct { int port; uint8_t g, i, t; const uint8_t *d; int len; int after_ms; } step[] = {
		{ 0, 0x0a, 0x01, 0x02, &ver, 1, 0 },		/* MISC_ME_VERSION */
		{ 1, 0x0a, 0x01, 0x02, &ver, 1, 0 },
		{ 0, 0x01, 0x09, 0x03, &on, 1, 2000 },		/* PWR_ENABLE_MODEM */
		{ 1, 0x01, 0x09, 0x03, &off, 1, 0 },
		{ 0, 0x01, 0x07, 0x01, normal, 2, 2000 },	/* PWR_PHONE_STATE normal (or low) */
		{ 0, 0x02, 0x18, 0x03, &unblock, 1, 3000 },	/* CALL_SET_CALL_BLOCK_STATUS */
	};
	const unsigned nsteps = sizeof step / sizeof step[0];
	unsigned next = 0;
	int phase = 0;		/* 0 waiting for the modem, 1 bring-up, 2 running */
	int first_look = 1;
	long ready_at = 0;	/* now_ms() the modem was seen ready (md1:4) */
	long due = 0, wait_until = now_ms() + 120000, last_tick = 0;
	uint8_t b[65536];

	for (;;) {
		long now = now_ms();
		if (phase == 0 && now - last_tick >= 1000) {
			last_tick = now;
			struct timespec bt;
			clock_gettime(CLOCK_BOOTTIME, &bt);
			if (!modem_ready()) {
				if (now > wait_until) {
					say("the modem is not ready");
					return 1;
				}
			} else if (!ready_at) {
				/* the first time seen ready: already at our start long
				 * after the boot (a13-ril restarted) the modem has run
				 * long enough; else count from now */
				ready_at = (first_look && bt.tv_sec >= 120) ? now - READY_WAIT : now;
			}
			first_look = 0;
			if (ready_at && bt.tv_sec >= 45 && now - ready_at >= READY_WAIT) {
				/* not before 45 s after boot, nor 38 s after the modem
				 * came up (see above): after the charger screen the boot
				 * is a minute old when the modem starts */
				for (int p = 0; p < 2; p++) {
					char dev[160];
					snprintf(dev, sizeof dev, DEV_DIR "/umts_ipc%d", p);
					ipc[p] = open(dev, O_RDWR | O_CLOEXEC | O_NONBLOCK);
					if (ipc[p] < 0) {
						say("%s: %s", dev, strerror(errno));
						return 1;
					}
					/* EPOLLWAKEUP: a packet that woke the phone holds it until read */
					struct epoll_event ev = { .events = EPOLLIN | EPOLLWAKEUP, .data.u32 = p };
					if (epoll_ctl(epfd, EPOLL_CTL_ADD, ipc[p], &ev) < 0) {
						ev.events = EPOLLIN;
						epoll_ctl(epfd, EPOLL_CTL_ADD, ipc[p], &ev);
					}
				}
				phase = 1;
				due = now + 500;
			}
		}
		while (phase == 1 && next < nsteps && now >= due) {
			if (step[next].g == 0x01 && step[next].i == 0x07) {
				int low = rf_blocked || want_low;
				send_frame(0, 0x01, 0x07, 0x01, low ? lpm : normal, 2);
				radio_on = !low;
				say("radio %s", low ? "low power (airplane mode)" : "on");
			} else
				send_frame(step[next].port, step[next].g, step[next].i, step[next].t, step[next].d,
					   step[next].len);
			next++;
			if (next < nsteps)
				due = now + step[next].after_ms;
			else {
				phase = 2;
				up = 1;
				state("idle");
				tell("radio %s", radio_on ? "on" : "low");
				inhibit_update();
				state_query_soon(1000);	/* registered already? (a restart) */
			}
		}
		timers(now);

		long timeout = 1000;
		if (phase == 1 && due - now < timeout)
			timeout = due - now;
		long wt = svc_walk_tick();
		if (wt < timeout)
			timeout = wt;
		if (dtmf_n && dtmf_due - now < timeout)
			timeout = dtmf_due - now;
		if (timeout < 0)
			timeout = 0;
		struct epoll_event evs[8];
		int n = epoll_wait(epfd, evs, 8, (int)timeout);
		if (n < 0 && errno != EINTR)
			return 1;
		for (int e = 0; e < n; e++) {
			uint32_t id = evs[e].data.u32;
			if (id <= 1) {
				int r = read(ipc[id], b, sizeof b);
				if (r > 0)
					ipc_data(id, b, r);
			} else if (id == 2) {
				char c[256];
				ssize_t r = read(cmd, c, sizeof c - 1);
				if (r > 0) {
					c[r] = 0;
					for (char *line = strtok(c, "\n"); line; line = strtok(NULL, "\n"))
						command(line);
				}
			} else if (id == 3)
				client_accept();
			else if (id == 4)
				rfkill_read();
			else if (id >= 100 && id < 100 + NCLIENTS && clients[id - 100] >= 0)
				client_read(id - 100);
		}
		/* a13-speechd gone by itself (an error): reap it */
		if (speech > 0 && waitpid(speech, NULL, WNOHANG) == speech) {
			speech = 0;
			if (speech_cmd >= 0)
				close(speech_cmd);
			speech_cmd = -1;
		}
		inhibit_update();
		if (phase == 2 && !modem_ready()) {
			say("the modem left READY");
			speech_off();
			radio_on = 0;
			inhibit_update();
			tell("radio starting");
			state("off");
			return 1;	/* systemd starts us again */
		}
	}
}

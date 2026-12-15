// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * a13-mm: the SM-A137F's modem on D-Bus as ModemManager shows a modem
 * (org.freedesktop.ModemManager1), so that the desktop's own apps work
 * with it: GNOME Calls (Modem.Voice, Call), Chatty (Modem.Messaging, Sms),
 * NetworkManager and GNOME Shell (Modem, Modem3gpp: state and signal).
 * It speaks no modem protocol itself: a13-ril (root) runs Samsung IPC and
 * tells a13-mm what happens over a private socket
 * (/run/a13-ril/mm.sock, a line protocol, numbers and texts in hex), and
 * a13-mm asks a13-ril to dial, answer, hang up, send DTMF and SMS.
 * a13-mm runs unprivileged (user a13-mm); only it may use the socket.
 *
 * Objects (as ModemManager names them):
 *   /org/freedesktop/ModemManager1            the manager, ObjectManager
 *   /org/freedesktop/ModemManager1/Modem/0    Modem, Modem3gpp, Modem.Voice,
 *                                             Modem.Messaging
 *   /org/freedesktop/ModemManager1/SIM/0      Sim (EmergencyNumbers; Imsi
 *                                             holds the country code (MCC)
 *                                             only, the rest is never shown)
 *   /org/freedesktop/ModemManager1/Call/N     a call
 *   /org/freedesktop/ModemManager1/SMS/N      a message
 *   /org/a13/Telephony                        org.a13.Telephony1: the
 *                                             loudspeaker, the microphone's
 *                                             mute and the screen state
 *                                             (from a13-callaudio)
 * Who may act: methods that change something, and reading a call's or a
 * message's properties, only root and the user of the active session on
 * seat0 (/run/systemd/seats/seat0). Listing the calls and the messages
 * (object paths only) is for everyone, as with ModemManager. Numbers and
 * texts are never logged. At start a13-mm takes a13-ril's state first and
 * only then the bus name (see main). Methods of ModemManager's API it has
 * no use for answer Error.Core.Unsupported.
 *
 *   a13-mm [-v] [--session]   (--session: on the session bus, for tests)
 */
#include "a13-dbus.h"
#include <fcntl.h>
#include <signal.h>
#include <sys/stat.h>

#define MM_NAME "org.freedesktop.ModemManager1"
#define MM_PATH "/org/freedesktop/ModemManager1"
#define MODEM_PATH MM_PATH "/Modem/0"
#define SIM_PATH MM_PATH "/SIM/0"
#define A13_PATH "/org/a13/Telephony"
#define A13_IFACE "org.a13.Telephony1"
#define IF_MODEM MM_NAME ".Modem"
#define IF_3GPP MM_NAME ".Modem.Modem3gpp"
#define IF_VOICE MM_NAME ".Modem.Voice"
#define IF_MSG MM_NAME ".Modem.Messaging"
#define IF_SIM MM_NAME ".Sim"
#define IF_CALL MM_NAME ".Call"
#define IF_SMS MM_NAME ".Sms"
#define IF_PROPS "org.freedesktop.DBus.Properties"
#define IF_OM "org.freedesktop.DBus.ObjectManager"
#define ERR_UNSUPPORTED MM_NAME ".Error.Core.Unsupported"
#define ERR_FAILED MM_NAME ".Error.Core.Failed"
#define ERR_WRONG_STATE MM_NAME ".Error.Core.WrongState"
#define ERR_UNAUTHORIZED MM_NAME ".Error.Core.Unauthorized"
#define ERR_NOT_FOUND MM_NAME ".Error.Core.NotFound"
#define ERR_INVALID_ARGS "org.freedesktop.DBus.Error.InvalidArgs"
#define RIL_SOCK "/run/a13-ril/mm.sock"
#ifndef SEND_REPLY_MS
#define SEND_REPLY_MS 20000	/* the latest answer to Sms.Send (see main) */
#endif
#ifndef UNSTARTED_MS
#define UNSTARTED_MS 30000	/* an outgoing call never started is dropped */
#endif

/* ModemManager's values */
enum { MS_FAILED = -1, MS_UNKNOWN = 0, MS_LOCKED = 2, MS_DISABLED = 3, MS_ENABLING = 5,
       MS_ENABLED = 6, MS_SEARCHING = 7, MS_REGISTERED = 8 };
enum { REG_IDLE = 0, REG_HOME = 1, REG_SEARCHING = 2, REG_DENIED = 3, REG_UNKNOWN = 4, REG_ROAMING = 5 };
enum { CS_UNKNOWN = 0, CS_DIALING = 1, CS_RINGING_OUT = 2, CS_RINGING_IN = 3, CS_ACTIVE = 4,
       CS_HELD = 5, CS_WAITING = 6, CS_TERMINATED = 7 };
enum { CR_UNKNOWN = 0, CR_OUTGOING_STARTED = 1, CR_INCOMING_NEW = 2, CR_ACCEPTED = 3,
       CR_TERMINATED = 4, CR_REFUSED_OR_BUSY = 5, CR_ERROR = 6 };
enum { SS_UNKNOWN = 0, SS_STORED = 1, SS_RECEIVED = 3, SS_SENDING = 4, SS_SENT = 5 };

static int verbose;
static struct dbus bus;
static int ril = -1;		/* the socket to a13-ril */
static char rilbuf[65536];
static size_t rillen;
static int exported;		/* the modem object is on the bus */

static void say(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void say(const char *fmt, ...)
{
	va_list a;
	va_start(a, fmt);
	fputs("a13-mm: ", stderr);
	vfprintf(stderr, fmt, a);
	fputc('\n', stderr);
	va_end(a);
}

static long now_ms(void)
{
	struct timespec t;
	clock_gettime(CLOCK_MONOTONIC, &t);
	return t.tv_sec * 1000L + t.tv_nsec / 1000000;
}

/* ---- what a13-ril told us ---- */

static struct {
	char radio[16];		/* starting, on, low */
	char sim[16];		/* init, ready, absent, locked, error */
	int reg;		/* REG_* of the CS domain */
	uint32_t act;		/* MM access technology bits */
	int signal;		/* 0..100 */
	char mcc[4];
	char ecc[256];		/* "112,911,..." */
	int speaker, muted, screen;
} md = { "starting", "init", REG_UNKNOWN, 0, 0, "", "", 0, 0, 1 };

static int modem_state(void)
{
	if (!strcmp(md.sim, "absent") || !strcmp(md.sim, "error"))
		return MS_FAILED;
	if (!strcmp(md.sim, "locked"))
		return MS_LOCKED;
	if (!strcmp(md.radio, "low"))
		return MS_DISABLED;
	if (strcmp(md.radio, "on"))
		return MS_ENABLING;
	if (md.reg == REG_HOME || md.reg == REG_ROAMING)
		return MS_REGISTERED;
	if (md.reg == REG_SEARCHING)
		return MS_SEARCHING;
	return MS_ENABLED;
}

/* ---- calls and messages ---- */

#define NCALLS 4
#define NSMS 64

struct call {
	int used;
	unsigned n;		/* .../Call/n */
	int ril_id;		/* the modem's call id, -1 before it has one */
	int dir;		/* 1 in, 2 out */
	int state, reason;
	char number[100];
	long created_ms, ended_ms;
	char owner[64];		/* outgoing: the unique bus name that created it */
};

struct sms {
	int used;
	unsigned n;		/* .../SMS/n */
	unsigned key;		/* a13-ril's message key (received ones), 0 */
	int state, pdutype, storage;
	unsigned mr;
	char number[100];
	char *text;
	char ts[40];
	int report;
	/* a pending Send(): whom to answer */
	char send_to[64];
	uint32_t send_serial;
	unsigned tag;
	long send_ms;		/* when Send() came */
	int replied;		/* Send() answered before a13-ril's result */
};

static struct call calls[NCALLS];
static struct sms smss[NSMS];
static unsigned next_call = 1, next_sms = 1, next_tag = 1;

static void call_path(const struct call *c, char *p, size_t n) { snprintf(p, n, MM_PATH "/Call/%u", c->n); }
static void sms_path(const struct sms *s, char *p, size_t n) { snprintf(p, n, MM_PATH "/SMS/%u", s->n); }

static struct call *call_by_path(const char *path)
{
	unsigned n;
	if (!path || sscanf(path, MM_PATH "/Call/%u", &n) != 1)
		return NULL;
	for (int i = 0; i < NCALLS; i++)
		if (calls[i].used && calls[i].n == n)
			return &calls[i];
	return NULL;
}

static struct sms *sms_by_path(const char *path)
{
	unsigned n;
	if (!path || sscanf(path, MM_PATH "/SMS/%u", &n) != 1)
		return NULL;
	for (int i = 0; i < NSMS; i++)
		if (smss[i].used && smss[i].n == n)
			return &smss[i];
	return NULL;
}

/* ---- properties ---- */

struct pctx {
	struct dw *w;
	const char *only;	/* one property, or all */
	int get;		/* Get: the variant alone */
	int found;
};

static int pbeg(struct pctx *p, const char *name, const char *sig)
{
	if (p->only && strcmp(p->only, name))
		return 0;
	p->found = 1;
	if (p->get)
		dw_sig(p->w, sig);
	else
		dw_entry(p->w, name, sig);
	return 1;
}

#define P(name, sig) if (pbeg(p, name, sig))

static void empty_array(struct dw *w, size_t a) { dw_aend(w, dw_abegin(w, a)); }

static void props_modem(struct pctx *p)
{
	struct dw *w = p->w;
	int st = modem_state();
	P("Sim", "o") dw_str(w, SIM_PATH);
	P("SimSlots", "ao") empty_array(w, 4);
	P("PrimarySimSlot", "u") dw_u32(w, 0);
	P("Bearers", "ao") empty_array(w, 4);
	P("SupportedCapabilities", "au") {
		struct dmark m = dw_abegin(w, 4);
		dw_u32(w, 0x4 | 0x8);	/* GSM/UMTS, LTE */
		dw_aend(w, m);
	}
	P("CurrentCapabilities", "u") dw_u32(w, 0x4 | 0x8);
	P("MaxBearers", "u") dw_u32(w, 0);
	P("MaxActiveBearers", "u") dw_u32(w, 0);
	P("MaxActiveMultiplexedBearers", "u") dw_u32(w, 0);
	P("Manufacturer", "s") dw_str(w, "Samsung");
	P("Model", "s") dw_str(w, "Galaxy A13 (SM-A137F)");
	P("Revision", "s") dw_str(w, "");
	P("CarrierConfiguration", "s") dw_str(w, "");
	P("CarrierConfigurationRevision", "s") dw_str(w, "");
	P("HardwareRevision", "s") dw_str(w, "");
	P("DeviceIdentifier", "s") dw_str(w, "a13-modem-0");
	P("Device", "s") dw_str(w, "/sys/devices/platform/soc/10209000.modem");
	P("Physdev", "s") dw_str(w, "/sys/devices/platform/soc/10209000.modem");
	P("Drivers", "as") {
		static const char *const d[] = { "mtk-ccci-mt6768", NULL };
		dw_strv(w, d);
	}
	P("Plugin", "s") dw_str(w, "a13-ril");
	P("PrimaryPort", "s") dw_str(w, "umts_ipc0");
	P("Ports", "a(su)") {
		struct dmark m = dw_abegin(w, 8);
		dw_align(w, 8);
		dw_str(w, "umts_ipc0");
		dw_u32(w, 1);	/* MM_MODEM_PORT_TYPE_UNKNOWN */
		dw_aend(w, m);
	}
	P("EquipmentIdentifier", "s") dw_str(w, "");
	P("UnlockRequired", "u") dw_u32(w, !strcmp(md.sim, "locked") ? 2 /* SIM_PIN */ : 1 /* NONE */);
	P("UnlockRetries", "a{uu}") empty_array(w, 8);
	P("State", "i") dw_i32(w, st);
	P("StateFailedReason", "u") dw_u32(w, st == MS_FAILED ? (!strcmp(md.sim, "absent") ? 2 : 3) : 0);
	P("AccessTechnologies", "u") dw_u32(w, st == MS_REGISTERED ? md.act : 0);
	P("SignalQuality", "(ub)") {
		dw_align(w, 8);
		dw_u32(w, !strcmp(md.radio, "on") ? md.signal : 0);
		dw_bool(w, 1);
	}
	P("OwnNumbers", "as") empty_array(w, 4);
	P("PowerState", "u") dw_u32(w, !strcmp(md.radio, "low") ? 2 : 3);
	P("SupportedModes", "a(uu)") {
		struct dmark m = dw_abegin(w, 8);
		dw_align(w, 8);
		dw_u32(w, 0x2 | 0x4 | 0x8);	/* 2G, 3G, 4G */
		dw_u32(w, 0x8);
		dw_aend(w, m);
	}
	P("CurrentModes", "(uu)") {
		dw_align(w, 8);
		dw_u32(w, 0x2 | 0x4 | 0x8);
		dw_u32(w, 0x8);
	}
	P("SupportedBands", "au") empty_array(w, 4);
	P("CurrentBands", "au") empty_array(w, 4);
	P("SupportedIpFamilies", "u") dw_u32(w, 0);
}

static void props_3gpp(struct pctx *p)
{
	struct dw *w = p->w;
	P("Imei", "s") dw_str(w, "");
	P("RegistrationState", "u") dw_u32(w, md.reg);
	P("OperatorCode", "s") dw_str(w, "");
	P("OperatorName", "s") dw_str(w, "");
	P("EnabledFacilityLocks", "u") dw_u32(w, 0);
	P("SubscriptionState", "u") dw_u32(w, 0);
	P("EpsUeModeOperation", "u") dw_u32(w, 2);	/* CSPS_2: CS fallback */
	P("Pco", "a(ubay)") empty_array(w, 8);
	P("InitialEpsBearer", "o") dw_str(w, "/");
	P("InitialEpsBearerSettings", "a{sv}") empty_array(w, 8);
	P("PacketServiceState", "u") dw_u32(w, 0);
	P("Nr5gRegistrationSettings", "a{sv}") empty_array(w, 8);
}

static int emergency_only(void)
{
	return !strcmp(md.radio, "on") && md.reg != REG_HOME && md.reg != REG_ROAMING;
}

static void props_voice(struct pctx *p)
{
	struct dw *w = p->w;
	P("Calls", "ao") {
		struct dmark m = dw_abegin(w, 4);
		for (int i = 0; i < NCALLS; i++)
			if (calls[i].used) {
				char path[96];
				call_path(&calls[i], path, sizeof path);
				dw_str(w, path);
			}
		dw_aend(w, m);
	}
	P("EmergencyOnly", "b") dw_bool(w, emergency_only());
}

static void props_msg(struct pctx *p)
{
	struct dw *w = p->w;
	P("Messages", "ao") {
		struct dmark m = dw_abegin(w, 4);
		for (int i = 0; i < NSMS; i++)
			if (smss[i].used) {
				char path[96];
				sms_path(&smss[i], path, sizeof path);
				dw_str(w, path);
			}
		dw_aend(w, m);
	}
	P("SupportedStorages", "au") {
		struct dmark m = dw_abegin(w, 4);
		dw_u32(w, 2);	/* ME */
		dw_aend(w, m);
	}
	P("DefaultStorage", "u") dw_u32(w, 2);
}

/* the emergency numbers as a list */
static void ecc_list(struct dw *w)
{
	struct dmark m = dw_abegin(w, 4);
	char tmp[256];
	snprintf(tmp, sizeof tmp, "%s", md.ecc[0] ? md.ecc : "112,911");
	for (char *s = strtok(tmp, ","); s; s = strtok(NULL, ","))
		dw_str(w, s);
	dw_aend(w, m);
}

static void props_sim(struct pctx *p)
{
	struct dw *w = p->w;
	P("Active", "b") dw_bool(w, !strcmp(md.sim, "ready"));
	P("SimIdentifier", "s") dw_str(w, "");
	P("Imsi", "s") dw_str(w, md.mcc);	/* the country code only, by design */
	P("Eid", "s") dw_str(w, "");
	P("OperatorIdentifier", "s") dw_str(w, "");
	P("OperatorName", "s") dw_str(w, "");
	P("EmergencyNumbers", "as") ecc_list(w);
	P("PreferredNetworks", "a(su)") empty_array(w, 8);
	P("Gid1", "ay") empty_array(w, 1);
	P("Gid2", "ay") empty_array(w, 1);
	P("SimType", "u") dw_u32(w, 1);		/* PHYSICAL */
	P("EsimStatus", "u") dw_u32(w, 0);
	P("Removability", "u") dw_u32(w, 1);	/* REMOVABLE */
}

static void props_call(struct pctx *p, struct call *c)
{
	struct dw *w = p->w;
	P("State", "i") dw_i32(w, c->state);
	P("StateReason", "i") dw_i32(w, c->reason);
	P("Direction", "i") dw_i32(w, c->dir);
	P("Number", "s") dw_str(w, c->number);
	P("Multiparty", "b") dw_bool(w, 0);
	P("AudioPort", "s") dw_str(w, "");
	P("AudioFormat", "a{sv}") empty_array(w, 8);
}

static void props_sms(struct pctx *p, struct sms *s)
{
	struct dw *w = p->w;
	P("State", "u") dw_u32(w, s->state);
	P("PduType", "u") dw_u32(w, s->pdutype);
	P("Number", "s") dw_str(w, s->number);
	P("Text", "s") dw_str(w, s->text ? s->text : "");
	P("Data", "ay") empty_array(w, 1);
	P("SMSC", "s") dw_str(w, "");
	P("Validity", "(uv)") {
		dw_align(w, 8);
		dw_u32(w, 0);	/* UNKNOWN */
		dw_sig(w, "u");
		dw_u32(w, 0);
	}
	P("Class", "i") dw_i32(w, -1);
	P("TeleserviceId", "u") dw_u32(w, 0);
	P("ServiceCategory", "u") dw_u32(w, 0);
	P("DeliveryReportRequest", "b") dw_bool(w, s->report);
	P("MessageReference", "u") dw_u32(w, s->mr);
	P("Timestamp", "s") dw_str(w, s->ts);
	P("DischargeTimestamp", "s") dw_str(w, "");
	P("DeliveryState", "u") dw_u32(w, 0x100);	/* UNKNOWN */
	P("Storage", "u") dw_u32(w, s->storage);
}

static void props_a13(struct pctx *p)
{
	struct dw *w = p->w;
	P("Speaker", "b") dw_bool(w, md.speaker);
	P("Muted", "b") dw_bool(w, md.muted);
}

/* the properties of (path, interface); 0 if there is no such interface */
static int props(const char *path, const char *iface, struct pctx *p)
{
	if (!strcmp(path, MODEM_PATH) && exported) {
		if (!strcmp(iface, IF_MODEM))
			props_modem(p);
		else if (!strcmp(iface, IF_3GPP))
			props_3gpp(p);
		else if (!strcmp(iface, IF_VOICE))
			props_voice(p);
		else if (!strcmp(iface, IF_MSG))
			props_msg(p);
		else
			return 0;
		return 1;
	}
	if (!strcmp(path, SIM_PATH) && exported && !strcmp(iface, IF_SIM)) {
		props_sim(p);
		return 1;
	}
	if (!strcmp(path, MM_PATH) && !strcmp(iface, MM_NAME)) {
		P("Version", "s") dw_str(p->w, "1.24.0");
		return 1;
	}
	if (!strcmp(path, A13_PATH) && !strcmp(iface, A13_IFACE)) {
		props_a13(p);
		return 1;
	}
	struct call *c = call_by_path(path);
	if (c && !strcmp(iface, IF_CALL)) {
		props_call(p, c);
		return 1;
	}
	struct sms *s = sms_by_path(path);
	if (s && !strcmp(iface, IF_SMS)) {
		props_sms(p, s);
		return 1;
	}
	return 0;
}

/* PropertiesChanged for some names ("A,B,C") of an interface */
static void changed(const char *path, const char *iface, const char *names)
{
	if (!exported && strcmp(path, A13_PATH))
		return;
	struct dmsg_out o;
	dbus_signal_begin(&bus, &o, path, IF_PROPS, "PropertiesChanged", "sa{sv}as");
	dw_str(&o.w, iface);
	struct dmark m = dw_abegin(&o.w, 8);
	char tmp[256];
	snprintf(tmp, sizeof tmp, "%s", names);
	for (char *n = strtok(tmp, ","); n; n = strtok(NULL, ",")) {
		struct pctx p = { &o.w, n, 0, 0 };
		props(path, iface, &p);
	}
	dw_aend(&o.w, m);
	empty_array(&o.w, 4);
	dbus_send(&bus, &o);
}

/* the modem object's interfaces with all their properties: a{sa{sv}} */
static void modem_ifaces(struct dw *w)
{
	static const char *const ifs[] = { IF_MODEM, IF_3GPP, IF_VOICE, IF_MSG };
	struct dmark m = dw_abegin(w, 8);
	for (unsigned i = 0; i < 4; i++) {
		dw_align(w, 8);
		dw_str(w, ifs[i]);
		struct dmark d = dw_abegin(w, 8);
		struct pctx p = { w, NULL, 0, 0 };
		props(MODEM_PATH, ifs[i], &p);
		dw_aend(w, d);
	}
	dw_aend(w, m);
}

static void export_modem(int on)
{
	if (on == exported)
		return;
	struct dmsg_out o;
	if (on) {
		exported = 1;
		dbus_signal_begin(&bus, &o, MM_PATH, IF_OM, "InterfacesAdded", "oa{sa{sv}}");
		dw_str(&o.w, MODEM_PATH);
		modem_ifaces(&o.w);
		say("modem on the bus");
	} else {
		dbus_signal_begin(&bus, &o, MM_PATH, IF_OM, "InterfacesRemoved", "oas");
		dw_str(&o.w, MODEM_PATH);
		static const char *const ifs[] = { IF_MODEM, IF_3GPP, IF_VOICE, IF_MSG, NULL };
		dw_strv(&o.w, ifs);
		exported = 0;
		say("modem off the bus");
	}
	dbus_send(&bus, &o);
}

static void signal_path(const char *path, const char *iface, const char *member)
{
	struct dmsg_out o;
	dbus_signal_begin(&bus, &o, MODEM_PATH, iface, member, "o");
	dw_str(&o.w, path);
	dbus_send(&bus, &o);
}

/* ---- a13-ril ---- */

static void ril_send(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void ril_send(const char *fmt, ...)
{
	static char line[40000];
	va_list a;
	va_start(a, fmt);
	int n = vsnprintf(line, sizeof line - 1, fmt, a);
	va_end(a);
	if (ril < 0 || n <= 0 || n >= (int)sizeof line - 1)
		return;
	line[n++] = '\n';
	if (send(ril, line, n, MSG_NOSIGNAL) != n)
		say("a13-ril: %s", strerror(errno));
	if (verbose)
		say("> %.*s", (int)strcspn(line, " \n"), line);	/* the command only */
}

static void call_set_state(struct call *c, int state, int reason)
{
	if (c->state == state && c->reason == reason)
		return;
	int old = c->state;
	c->state = state;
	c->reason = reason;
	if (state == CS_TERMINATED)
		c->ended_ms = now_ms();
	char path[96];
	call_path(c, path, sizeof path);
	struct dmsg_out o;
	dbus_signal_begin(&bus, &o, path, IF_CALL, "StateChanged", "iiu");
	dw_i32(&o.w, old);
	dw_i32(&o.w, state);
	dw_u32(&o.w, reason);
	dbus_send(&bus, &o);
	changed(path, IF_CALL, "State,StateReason");
	say("call %u: state %d (reason %d)", c->n, state, reason);
}

static struct call *call_new(int dir, const char *number)
{
	for (int i = 0; i < NCALLS; i++)
		if (!calls[i].used) {
			struct call *c = &calls[i];
			memset(c, 0, sizeof *c);
			c->used = 1;
			c->n = next_call++;
			c->ril_id = -1;
			c->dir = dir;
			c->created_ms = now_ms();
			snprintf(c->number, sizeof c->number, "%s", number);
			return c;
		}
	return NULL;
}

/*
 * The Calls property first, then CallAdded, as ModemManager does
 * (mm-iface-modem-voice.c: the list, a flush, then the signal). libmm-glib's
 * mm_modem_voice_list_calls(), which GNOME Calls runs on CallAdded, reads
 * the CACHED Calls property, not ListCalls: with the signal first the new
 * call was not in it ("No calls on MMModemVoice ... after call-added
 * signal"), Calls never showed or started the call. The same for
 * Messaging (Messages, then Added; Chatty's mm_modem_messaging_list()).
 * Call and SMS objects are not in the ObjectManager (as in ModemManager:
 * libmm-glib's MMManager would take them for modems); they answer
 * Properties.GetAll from the moment they are in the list.
 */
static void call_announce(struct call *c)
{
	char path[96];
	call_path(c, path, sizeof path);
	changed(MODEM_PATH, IF_VOICE, "Calls");
	signal_path(path, IF_VOICE, "CallAdded");
}

static void call_delete(struct call *c)
{
	char path[96];
	call_path(c, path, sizeof path);
	c->used = 0;
	changed(MODEM_PATH, IF_VOICE, "Calls");
	signal_path(path, IF_VOICE, "CallDeleted");
	say("call %u deleted", c->n);
}

/* the messages: Messages first, then Added or Deleted (see above) */
static void sms_signal(const char *path, int added, int received)
{
	changed(MODEM_PATH, IF_MSG, "Messages");
	struct dmsg_out o;
	if (added) {
		dbus_signal_begin(&bus, &o, MODEM_PATH, IF_MSG, "Added", "ob");
		dw_str(&o.w, path);
		dw_bool(&o.w, received);
	} else {
		dbus_signal_begin(&bus, &o, MODEM_PATH, IF_MSG, "Deleted", "o");
		dw_str(&o.w, path);
	}
	dbus_send(&bus, &o);
}

/* the call that is not over yet */
static struct call *call_live(void)
{
	for (int i = 0; i < NCALLS; i++)
		if (calls[i].used && calls[i].state != CS_TERMINATED)
			return &calls[i];
	return NULL;
}

static int call_state_word(const char *s, int dir)
{
	if (!strcmp(s, "dialing")) return CS_DIALING;
	if (!strcmp(s, "alerting")) return CS_RINGING_OUT;
	if (!strcmp(s, "incoming")) return CS_RINGING_IN;
	if (!strcmp(s, "waiting")) return CS_WAITING;
	if (!strcmp(s, "active")) return CS_ACTIVE;
	if (!strcmp(s, "held")) return CS_HELD;
	if (!strcmp(s, "ended")) return CS_TERMINATED;
	return dir == 1 ? CS_RINGING_IN : CS_DIALING;
}

/* "call ID in|out STATE REASON NUMBERHEX" */
static void ril_call(char **f, int nf)
{
	if (nf < 6)
		return;
	int id = atoi(f[1]), dir = !strcmp(f[2], "in") ? 1 : 2;
	int state = call_state_word(f[3], dir), reason = atoi(f[4]);
	char number[100];
	hex_dec(f[5], number, sizeof number);
	struct call *c = call_live();
	/* id 0: the modem has given none yet (a dial just sent, or a call
	   announced before its number came); SIPC call ids start at 1 */
	if (c && c->ril_id > 0 && id > 0 && c->ril_id != id && state != CS_TERMINATED) {
		/* a second call: not supported (Calls hangs it up too) */
		say("call: a second call (id %d) while call %u is on", id, c->n);
		return;
	}
	if (!c) {
		if (state == CS_TERMINATED)
			return;
		c = call_new(dir, number);
		if (!c)
			return;
		c->ril_id = id > 0 ? id : -1;
		c->state = state;
		c->reason = dir == 1 ? CR_INCOMING_NEW : CR_OUTGOING_STARTED;
		call_announce(c);
		say("call %u: %s, state %d", c->n, dir == 1 ? "incoming" : "outgoing", state);
		return;
	}
	if (id > 0)
		c->ril_id = id;
	if (number[0] && strcmp(number, c->number)) {
		char path[96];
		snprintf(c->number, sizeof c->number, "%s", number);
		call_path(c, path, sizeof path);
		changed(path, IF_CALL, "Number");
	}
	call_set_state(c, state, reason);
}

static void sms_free(struct sms *s)
{
	free(s->text);
	memset(s, 0, sizeof *s);
}

static struct sms *sms_new(void)
{
	for (int i = 0; i < NSMS; i++)
		if (!smss[i].used) {
			struct sms *s = &smss[i];
			memset(s, 0, sizeof *s);
			s->used = 1;
			s->n = next_sms++;
			return s;
		}
	return NULL;
}

/* "sms KEY TIMESTAMP NUMBERHEX TEXTHEX": a received message, kept by a13-ril */
static void ril_sms(char **f, int nf)
{
	if (nf < 5)
		return;
	unsigned key = strtoul(f[1], NULL, 10);
	for (int i = 0; i < NSMS; i++)
		if (smss[i].used && smss[i].key == key)
			return;		/* already shown */
	struct sms *s = sms_new();
	if (!s) {
		say("sms: no room for message %u (64 not yet taken by an app)", key);
		return;
	}
	s->key = key;
	s->state = SS_RECEIVED;
	s->pdutype = 1;		/* DELIVER */
	s->storage = 2;		/* ME */
	hex_dec(f[3], s->number, sizeof s->number);
	size_t tl = strlen(f[4]) / 2 + 1;
	s->text = malloc(tl + 1);
	if (s->text)
		hex_dec(f[4], s->text, tl + 1);
	if (strcmp(f[2], "-"))
		snprintf(s->ts, sizeof s->ts, "%s", f[2]);
	char path[96];
	sms_path(s, path, sizeof path);
	sms_signal(path, 1, 1);
	say("sms %u: received (a13-ril's %u)", s->n, key);
}

/* "sent TAG ok MR" / "sent TAG fail CODE" */
static void ril_sent(char **f, int nf)
{
	if (nf < 4)
		return;
	unsigned tag = strtoul(f[1], NULL, 10);
	for (int i = 0; i < NSMS; i++) {
		struct sms *s = &smss[i];
		if (!s->used || s->tag != tag)
			continue;
		char path[96];
		sms_path(s, path, sizeof path);
		struct dmsg m = { 0 };
		m.sender = s->send_to;
		m.serial = s->send_serial;
		s->tag = 0;
		/*
		 * Send() is answered FIRST, the new State and MessageReference
		 * follow. Chatty 0.8.9 (sms_send_cb) reads the cached reference
		 * when Send() returns: non-zero, it passes its GTask on to
		 * Messaging.Delete without a reference of its own and frees it
		 * on return, and sent_message_delete_cb then crashes on the
		 * freed task (SIGSEGV, seen on the phone 2026-11-27 02:16). With
		 * 0 it looks again 100 ms later, as ModemManager's modems give it.
		 */
		if (!strcmp(f[2], "ok")) {
			s->state = SS_SENT;
			s->mr = strtoul(f[3], NULL, 10);
			if (!s->replied)
				dbus_reply_empty(&bus, &m);
			changed(path, IF_SMS, "State,MessageReference");
			say("sms %u: sent", s->n);
		} else {
			s->state = SS_UNKNOWN;
			if (!s->replied)
				dbus_reply_error(&bus, &m, MM_NAME ".Error.MessageError.NetworkFailure",
						 "the network did not take the message");
			changed(path, IF_SMS, "State");
			say("sms %u: not sent (%s)%s", s->n, f[3], s->replied ? ", after the app was told it went" : "");
		}
		s->replied = 0;
		return;
	}
}

static int reg_word(const char *s)
{
	if (!strcmp(s, "home")) return REG_HOME;
	if (!strcmp(s, "roaming")) return REG_ROAMING;
	if (!strcmp(s, "searching")) return REG_SEARCHING;
	if (!strcmp(s, "idle")) return REG_IDLE;
	if (!strcmp(s, "denied")) return REG_DENIED;
	return REG_UNKNOWN;
}

static uint32_t act_word(const char *s)
{
	if (!strcmp(s, "lte")) return 0x4000;
	if (!strcmp(s, "umts")) return 0x20;
	if (!strcmp(s, "gsm")) return 0x2;
	return 0;
}

static void modem_changed(int old_state)
{
	int st = modem_state();
	changed(MODEM_PATH, IF_MODEM, "State,StateFailedReason,AccessTechnologies,SignalQuality,PowerState,UnlockRequired");
	changed(MODEM_PATH, IF_3GPP, "RegistrationState");
	changed(MODEM_PATH, IF_VOICE, "EmergencyOnly");
	changed(SIM_PATH, IF_SIM, "Active,Imsi,EmergencyNumbers");
	if (st != old_state && exported) {
		struct dmsg_out o;
		dbus_signal_begin(&bus, &o, MODEM_PATH, IF_MODEM, "StateChanged", "iiu");
		dw_i32(&o.w, old_state);
		dw_i32(&o.w, st);
		dw_u32(&o.w, 1);	/* USER_REQUESTED: as good as any */
		dbus_send(&bus, &o);
		say("modem state %d", st);
	}
}

static void ril_line(char *line)
{
	char *f[8];
	int nf = 0;
	for (char *t = strtok(line, " "); t && nf < 8; t = strtok(NULL, " "))
		f[nf++] = t;
	if (!nf)
		return;
	if (verbose)
		say("< %s", f[0]);
	int old = modem_state();
	if (!strcmp(f[0], "hello")) {
		export_modem(1);
	} else if (!strcmp(f[0], "radio") && nf > 1) {
		snprintf(md.radio, sizeof md.radio, "%s", f[1]);
		modem_changed(old);
	} else if (!strcmp(f[0], "sim") && nf > 1) {
		snprintf(md.sim, sizeof md.sim, "%s", f[1]);
		modem_changed(old);
	} else if (!strcmp(f[0], "reg") && nf > 2) {
		md.reg = reg_word(f[1]);
		md.act = act_word(f[2]);
		modem_changed(old);
	} else if (!strcmp(f[0], "signal") && nf > 1) {
		int q = atoi(f[1]);
		if (q != md.signal) {
			md.signal = q < 0 ? 0 : q > 100 ? 100 : q;
			changed(MODEM_PATH, IF_MODEM, "SignalQuality");
		}
	} else if (!strcmp(f[0], "mcc") && nf > 1) {
		if (strcmp(md.mcc, f[1])) {
			snprintf(md.mcc, sizeof md.mcc, "%.3s", f[1]);
			changed(SIM_PATH, IF_SIM, "Imsi");
		}
	} else if (!strcmp(f[0], "ecc") && nf > 1) {
		if (strcmp(md.ecc, f[1])) {
			snprintf(md.ecc, sizeof md.ecc, "%s", f[1]);
			changed(SIM_PATH, IF_SIM, "EmergencyNumbers");
		}
	} else if (!strcmp(f[0], "call"))
		ril_call(f, nf);
	else if (!strcmp(f[0], "sms"))
		ril_sms(f, nf);
	else if (!strcmp(f[0], "sent"))
		ril_sent(f, nf);
	else if (!strcmp(f[0], "route") && nf > 1) {
		md.speaker = !strcmp(f[1], "speaker");
		changed(A13_PATH, A13_IFACE, "Speaker");
	} else if (!strcmp(f[0], "mute") && nf > 1) {
		md.muted = atoi(f[1]) != 0;
		changed(A13_PATH, A13_IFACE, "Muted");
	}
}

static void ril_lost(void)
{
	if (ril >= 0)
		close(ril);
	ril = -1;
	rillen = 0;
	/* calls end with it; messages stay with a13-ril (shown again later) */
	for (int i = 0; i < NCALLS; i++)
		if (calls[i].used) {
			call_set_state(&calls[i], CS_TERMINATED, CR_ERROR);
			call_delete(&calls[i]);
		}
	for (int i = 0; i < NSMS; i++) {
		struct sms *s = &smss[i];
		if (s->used && s->tag) {	/* a Send() a13-ril will never answer */
			char path[96];
			sms_path(s, path, sizeof path);
			struct dmsg m = { 0 };
			m.sender = s->send_to;
			m.serial = s->send_serial;
			if (!s->replied)
				dbus_reply_error(&bus, &m, ERR_FAILED, "the modem went away");
			s->tag = 0;
			s->replied = 0;
			s->state = SS_UNKNOWN;
			changed(path, IF_SMS, "State");
			say("sms %u: not sent (a13-ril gone)", s->n);
		}
		if (s->used && s->key) {
			char path[96];
			sms_path(s, path, sizeof path);
			sms_free(s);
			sms_signal(path, 0, 0);
		}
	}
	export_modem(0);
	snprintf(md.radio, sizeof md.radio, "starting");
}

static void ril_connect(void)
{
	int s = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
	struct sockaddr_un a = { .sun_family = AF_UNIX };
	snprintf(a.sun_path, sizeof a.sun_path, "%s", getenv("A13_RIL_SOCK") ? getenv("A13_RIL_SOCK") : RIL_SOCK);
	if (s < 0 || connect(s, (struct sockaddr *)&a, sizeof a) < 0) {
		if (s >= 0)
			close(s);
		return;
	}
	ril = s;
	say("a13-ril connected");
	ril_send("sync");
}

static void ril_read(void)
{
	ssize_t k = recv(ril, rilbuf + rillen, sizeof rilbuf - 1 - rillen, MSG_DONTWAIT);
	if (k == 0 || (k < 0 && errno != EAGAIN && errno != EINTR)) {
		say("a13-ril gone");
		ril_lost();
		return;
	}
	if (k < 0)
		return;
	rillen += k;
	char *nl;
	while ((nl = memchr(rilbuf, '\n', rillen))) {
		*nl = 0;
		ril_line(rilbuf);
		size_t used = nl + 1 - rilbuf;
		memmove(rilbuf, nl + 1, rillen - used);
		rillen -= used;
	}
	if (rillen >= sizeof rilbuf - 1) {
		say("a13-ril: line too long");
		rillen = 0;
	}
}

/* ---- who may act ---- */

static long active_uid(void)
{
	char b[512];
	long uid = -1;
	FILE *f = fopen("/run/systemd/seats/seat0", "r");
	if (!f)
		return -1;
	while (fgets(b, sizeof b, f))
		if (!strncmp(b, "ACTIVE_UID=", 11))
			uid = strtol(b + 11, NULL, 10);
	fclose(f);
	return uid;
}

static int session_bus_test;

static int allowed(const struct dmsg *m)
{
	long uid = dbus_caller_uid(&bus, m->sender);
	if (uid == 0 || (uid >= 0 && uid == active_uid()))
		return 1;
	if (session_bus_test && uid == (long)getuid())
		return 1;
	return 0;
}

/* ---- the methods ---- */

static void reply_path(const struct dmsg *m, const char *path)
{
	struct dmsg_out o;
	dbus_reply_begin(&bus, &o, m, "o");
	dw_str(&o.w, path);
	dbus_send(&bus, &o);
}

/* reads a{sv}: the string values of the keys asked for */
static int read_props(struct dr *r, const char *k1, char *v1, size_t n1, const char *k2, char *v2, size_t n2)
{
	uint32_t len = dr_u32(r);
	dr_align(r, 8);
	size_t end = r->pos + len;
	if (r->err || end > r->end)
		return -1;
	while (!r->err && r->pos < end) {
		dr_align(r, 8);
		const char *k = dr_str(r);
		const char *vs = dr_sig(r);
		if (r->err)
			return -1;
		if (!strcmp(vs, "s") && k1 && !strcmp(k, k1))
			snprintf(v1, n1, "%s", dr_str(r));
		else if (!strcmp(vs, "s") && k2 && !strcmp(k, k2))
			snprintf(v2, n2, "%s", dr_str(r));
		else
			dr_skip(r, &vs, 0);
	}
	return r->err ? -1 : 0;
}

static int valid_number(const char *n)
{
	if (!*n || strlen(n) > 40)
		return 0;
	for (const char *p = n; *p; p++)
		if (!(( *p >= '0' && *p <= '9') || *p == '*' || *p == '#' || (*p == '+' && p == n)))
			return 0;
	return 1;
}

/* digits from what an app gives ("+7 (900) 123-45-67" and the like) */
static void clean_number(const char *in, char *out, size_t room)
{
	size_t o = 0;
	for (const char *p = in; *p && o + 1 < room; p++)
		if ((*p >= '0' && *p <= '9') || *p == '*' || *p == '#' || (*p == '+' && o == 0))
			out[o++] = *p;
	out[o] = 0;
}

static void voice_method(const struct dmsg *m)
{
	const char *mb = m->member;
	struct dr r = m->body;
	if (!strcmp(mb, "ListCalls")) {
		struct dmsg_out o;
		dbus_reply_begin(&bus, &o, m, "ao");
		struct dmark a = dw_abegin(&o.w, 4);
		for (int i = 0; i < NCALLS; i++)
			if (calls[i].used) {
				char path[96];
				call_path(&calls[i], path, sizeof path);
				dw_str(&o.w, path);
			}
		dw_aend(&o.w, a);
		dbus_send(&bus, &o);
	} else if (!strcmp(mb, "CreateCall")) {
		char num[100] = "";
		if (read_props(&r, "number", num, sizeof num, NULL, NULL, 0) < 0) {
			dbus_reply_error(&bus, m, ERR_INVALID_ARGS, "bad properties");
			return;
		}
		char clean[100];
		clean_number(num, clean, sizeof clean);
		if (!valid_number(clean)) {
			dbus_reply_error(&bus, m, ERR_INVALID_ARGS, "not a phone number");
			return;
		}
		struct call *live = call_live();
		if (live && live->dir == 2 && live->state == CS_UNKNOWN) {
			/* created and never started (the app lost it): not a call */
			say("call %u: never started, dropped for a new one", live->n);
			call_delete(live);
			live = NULL;
		}
		if (live) {
			dbus_reply_error(&bus, m, ERR_WRONG_STATE, "a call is already on");
			return;
		}
		struct call *c = call_new(2, clean);
		if (!c) {
			/* the room is taken by ended calls no app deleted */
			for (int i = 0; i < NCALLS; i++)
				if (calls[i].used && calls[i].state == CS_TERMINATED)
					call_delete(&calls[i]);
			c = call_new(2, clean);
		}
		if (!c) {
			dbus_reply_error(&bus, m, ERR_FAILED, "too many calls");
			return;
		}
		c->state = CS_UNKNOWN;
		c->reason = CR_UNKNOWN;
		snprintf(c->owner, sizeof c->owner, "%s", m->sender ? m->sender : "");
		char path[96];
		call_path(c, path, sizeof path);
		/* in the list and announced before the answer, as ModemManager */
		call_announce(c);
		reply_path(m, path);
		say("call %u: created (outgoing, %zu digits)", c->n, strlen(clean));
	} else if (!strcmp(mb, "DeleteCall")) {
		const char *path = dr_str(&r);
		struct call *c = call_by_path(path);
		if (!c) {
			dbus_reply_error(&bus, m, ERR_NOT_FOUND, "no such call");
			return;
		}
		if (c->state != CS_TERMINATED && c->state != CS_UNKNOWN)
			ril_send("hangup");
		call_delete(c);
		dbus_reply_empty(&bus, m);
	} else if (!strcmp(mb, "HangupAll")) {
		if (call_live())
			ril_send("hangup");
		dbus_reply_empty(&bus, m);
	} else if (!strcmp(mb, "CallWaitingQuery")) {
		struct dmsg_out o;
		dbus_reply_begin(&bus, &o, m, "b");
		dw_bool(&o.w, 0);
		dbus_send(&bus, &o);
	} else if (!strcmp(mb, "CallWaitingSetup"))
		dbus_reply_empty(&bus, m);
	else
		dbus_reply_error(&bus, m, ERR_UNSUPPORTED, "not supported");
}

static void call_method(const struct dmsg *m, struct call *c)
{
	const char *mb = m->member;
	struct dr r = m->body;
	if (!strcmp(mb, "Start")) {
		if (c->dir != 2 || c->state != CS_UNKNOWN) {
			dbus_reply_error(&bus, m, ERR_WRONG_STATE, "not a new outgoing call");
			return;
		}
		/*
		 * Only the client that created the call starts it, and only
		 * soon. On 2026-11-27 a call the user had dialled (never started:
		 * the CallAdded order bug) was still listed 10 minutes later; a
		 * restarted GNOME Calls found it at its start and dialled it.
		 */
		if (strcmp(m->sender ? m->sender : "", c->owner)) {
			dbus_reply_error(&bus, m, ERR_WRONG_STATE, "the call was created by another client");
			say("call %u: Start from another client refused, the call dropped", c->n);
			call_delete(c);
			return;
		}
		if (now_ms() - c->created_ms > UNSTARTED_MS) {
			dbus_reply_error(&bus, m, ERR_WRONG_STATE, "the call was created too long ago");
			say("call %u: Start too late refused, the call dropped", c->n);
			call_delete(c);
			return;
		}
		if (ril < 0) {
			dbus_reply_error(&bus, m, ERR_WRONG_STATE, "the modem is not there");
			return;
		}
		char hex[2 * sizeof c->number + 1];
		hex_enc(c->number, strlen(c->number), hex);
		ril_send("dial %s", hex);
		call_set_state(c, CS_DIALING, CR_OUTGOING_STARTED);
		dbus_reply_empty(&bus, m);
	} else if (!strcmp(mb, "Accept")) {
		if (c->state != CS_RINGING_IN && c->state != CS_WAITING) {
			dbus_reply_error(&bus, m, ERR_WRONG_STATE, "this call is not ringing");
			return;
		}
		ril_send("answer");
		dbus_reply_empty(&bus, m);
	} else if (!strcmp(mb, "Hangup")) {
		if (c->state == CS_TERMINATED) {
			dbus_reply_empty(&bus, m);
			return;
		}
		if (c->state != CS_UNKNOWN)	/* never started: nothing to end at the modem */
			ril_send("hangup");
		call_set_state(c, CS_TERMINATED, CR_TERMINATED);
		dbus_reply_empty(&bus, m);
	} else if (!strcmp(mb, "SendDtmf")) {
		const char *d = dr_str(&r);
		char digits[64];
		size_t o = 0;
		for (; *d && o + 1 < sizeof digits; d++)
			if ((*d >= '0' && *d <= '9') || *d == '*' || *d == '#' || (*d >= 'A' && *d <= 'D'))
				digits[o++] = *d;
		digits[o] = 0;
		if (!o || c->state != CS_ACTIVE) {
			dbus_reply_error(&bus, m, o ? ERR_WRONG_STATE : ERR_INVALID_ARGS, "no DTMF now");
			return;
		}
		ril_send("dtmf %s", digits);	/* tones: not logged */
		dbus_reply_empty(&bus, m);
	} else
		dbus_reply_error(&bus, m, ERR_UNSUPPORTED, "not supported");
}

static void msg_method(const struct dmsg *m)
{
	const char *mb = m->member;
	struct dr r = m->body;
	if (!strcmp(mb, "List")) {
		struct dmsg_out o;
		dbus_reply_begin(&bus, &o, m, "ao");
		struct dmark a = dw_abegin(&o.w, 4);
		for (int i = 0; i < NSMS; i++)
			if (smss[i].used) {
				char path[96];
				sms_path(&smss[i], path, sizeof path);
				dw_str(&o.w, path);
			}
		dw_aend(&o.w, a);
		dbus_send(&bus, &o);
	} else if (!strcmp(mb, "Delete")) {
		const char *path = dr_str(&r);
		struct sms *s = sms_by_path(path);
		if (!s) {
			dbus_reply_error(&bus, m, ERR_NOT_FOUND, "no such message");
			return;
		}
		char p2[96];
		snprintf(p2, sizeof p2, "%s", path);
		if (s->key)
			ril_send("delete %u", s->key);	/* an app has it now */
		say("sms %u: deleted", s->n);
		if (s->tag && !s->replied) {	/* deleted while sending */
			struct dmsg sm = { 0 };
			sm.sender = s->send_to;
			sm.serial = s->send_serial;
			dbus_reply_error(&bus, &sm, ERR_FAILED, "the message was deleted");
		}
		sms_free(s);
		sms_signal(p2, 0, 0);
		dbus_reply_empty(&bus, m);
	} else if (!strcmp(mb, "Create")) {
		char num[100] = "", *text = malloc(8192);
		if (!text || read_props(&r, "number", num, sizeof num, "text", text, 8192) < 0) {
			free(text);
			dbus_reply_error(&bus, m, ERR_INVALID_ARGS, "bad properties");
			return;
		}
		char clean[100];
		clean_number(num, clean, sizeof clean);
		if (!valid_number(clean) || !text[0]) {
			free(text);
			dbus_reply_error(&bus, m, ERR_INVALID_ARGS, "a number and a text are needed");
			return;
		}
		struct sms *s = sms_new();
		if (!s) {
			free(text);
			dbus_reply_error(&bus, m, ERR_FAILED, "too many messages");
			return;
		}
		s->state = SS_UNKNOWN;
		s->pdutype = 2;		/* SUBMIT */
		snprintf(s->number, sizeof s->number, "%s", clean);
		s->text = text;
		char path[96];
		sms_path(s, path, sizeof path);
		sms_signal(path, 1, 0);
		reply_path(m, path);
		say("sms %u: created (to send)", s->n);
	} else if (!strcmp(mb, "SetDefaultStorage")) {
		if (dr_u32(&r) == 2)	/* ME: the only one */
			dbus_reply_empty(&bus, m);
		else
			dbus_reply_error(&bus, m, ERR_UNSUPPORTED, "only the phone's storage (ME)");
	} else
		dbus_reply_error(&bus, m, ERR_UNSUPPORTED, "not supported");
}

static void sms_method(const struct dmsg *m, struct sms *s)
{
	if (!strcmp(m->member, "Send")) {
		if (s->pdutype != 2 || s->state == SS_SENDING || s->state == SS_SENT) {
			dbus_reply_error(&bus, m, ERR_WRONG_STATE, "not a message to send");
			return;
		}
		if (ril < 0) {
			dbus_reply_error(&bus, m, ERR_WRONG_STATE, "the modem is not there");
			return;
		}
		size_t tl = strlen(s->text);
		char *th = malloc(2 * tl + 3), nh[2 * sizeof s->number + 1];
		if (!th) {
			dbus_reply_error(&bus, m, ERR_FAILED, "no memory");
			return;
		}
		hex_enc(s->text, tl, th);
		hex_enc(s->number, strlen(s->number), nh);
		s->tag = next_tag++;
		snprintf(s->send_to, sizeof s->send_to, "%s", m->sender ? m->sender : "");
		s->send_serial = m->serial;
		s->send_ms = now_ms();
		s->replied = 0;
		ril_send("send %u %s %s", s->tag, nh, th);
		free(th);
		s->state = SS_SENDING;
		char path[96];
		sms_path(s, path, sizeof path);
		changed(path, IF_SMS, "State");
		/* the reply comes with "sent" */
	} else if (!strcmp(m->member, "Store"))
		dbus_reply_error(&bus, m, ERR_UNSUPPORTED, "messages are not stored on the SIM");
	else
		dbus_reply_error(&bus, m, ERR_UNSUPPORTED, "not supported");
}

static void modem_method(const struct dmsg *m)
{
	const char *mb = m->member;
	struct dr r = m->body;
	if (!strcmp(mb, "Enable")) {
		int on = dr_u32(&r) != 0;
		ril_send("power %s", on ? "on" : "low");
		dbus_reply_empty(&bus, m);
	} else if (!strcmp(mb, "SetPowerState")) {
		uint32_t ps = dr_u32(&r);
		ril_send("power %s", ps == 3 ? "on" : "low");
		dbus_reply_empty(&bus, m);
	} else if (!strcmp(mb, "ListBearers")) {
		struct dmsg_out o;
		dbus_reply_begin(&bus, &o, m, "ao");
		empty_array(&o.w, 4);
		dbus_send(&bus, &o);
	} else if (!strcmp(mb, "GetCellInfo")) {	/* never given (the cell identifies a place) */
		struct dmsg_out o;
		dbus_reply_begin(&bus, &o, m, "aa{sv}");
		empty_array(&o.w, 4);
		dbus_send(&bus, &o);
	} else	/* CreateBearer (no mobile data), Reset, SetCurrentModes, Command ... */
		dbus_reply_error(&bus, m, ERR_UNSUPPORTED, "not supported");
}

static void a13_method(const struct dmsg *m)
{
	struct dr r = m->body;
	if (!strcmp(m->member, "SetSpeaker")) {
		int on = dr_u32(&r) != 0;
		ril_send("route %s", on ? "speaker" : "earpiece");
		md.speaker = on;
		changed(A13_PATH, A13_IFACE, "Speaker");
		dbus_reply_empty(&bus, m);
	} else if (!strcmp(m->member, "SetMute")) {
		int on = dr_u32(&r) != 0;
		ril_send("mute %d", on);
		md.muted = on;
		changed(A13_PATH, A13_IFACE, "Muted");
		dbus_reply_empty(&bus, m);
	} else if (!strcmp(m->member, "SetScreen")) {
		int on = dr_u32(&r) != 0;
		if (on != md.screen)
			ril_send("screen %d", on);
		md.screen = on;
		dbus_reply_empty(&bus, m);
	} else
		dbus_reply_error(&bus, m, ERR_UNSUPPORTED, "not supported");
}

static void managed_objects(const struct dmsg *m)
{
	struct dmsg_out o;
	dbus_reply_begin(&bus, &o, m, "a{oa{sa{sv}}}");
	struct dmark a = dw_abegin(&o.w, 8);
	if (exported) {
		dw_align(&o.w, 8);
		dw_str(&o.w, MODEM_PATH);
		modem_ifaces(&o.w);
	}
	dw_aend(&o.w, a);
	dbus_send(&bus, &o);
}

/* the interfaces' XML for Introspect (names and types; enough for busctl) */
static const char *intro_props(const char *path, const char *iface, char *out, size_t room)
{
	struct dw w = { 0 };
	struct pctx p = { &w, NULL, 0, 0 };
	size_t o = 0;
	out[0] = 0;
	if (!props(path, iface, &p)) {
		free(w.b);
		return out;
	}
	/* walk the a{sv} we wrote: name, signature */
	struct dr r = { w.b, 0, w.len, 0 };
	while (!r.err && r.pos < r.end) {
		dr_align(&r, 8);
		if (r.pos >= r.end)
			break;
		const char *k = dr_str(&r);
		const char *s = dr_sig(&r);
		if (r.err)
			break;
		o += snprintf(out + o, room - o, "<property name=\"%s\" type=\"%s\" access=\"read\"/>", k, s);
		if (o >= room)
			break;
		dr_skip(&r, &s, 0);
	}
	free(w.b);
	return out;
}

static void introspect(const struct dmsg *m)
{
	static char xml[16384], tmp[8192];
	const char *path = m->path;
	size_t o = 0;
	o += snprintf(xml + o, sizeof xml - o,
		      "<!DOCTYPE node PUBLIC \"-//freedesktop//DTD D-BUS Object Introspection 1.0//EN\" "
		      "\"http://www.freedesktop.org/standards/dbus/1.0/introspect.dtd\">\n<node>"
		      "<interface name=\"org.freedesktop.DBus.Introspectable\"><method name=\"Introspect\">"
		      "<arg type=\"s\" direction=\"out\"/></method></interface>");
	struct { const char *path, *iface, *methods; } t[] = {
		{ MM_PATH, MM_NAME, "<method name=\"ScanDevices\"/>" },
		{ MM_PATH, IF_OM, "<method name=\"GetManagedObjects\"><arg type=\"a{oa{sa{sv}}}\" direction=\"out\"/></method>"
		  "<signal name=\"InterfacesAdded\"><arg type=\"o\"/><arg type=\"a{sa{sv}}\"/></signal>"
		  "<signal name=\"InterfacesRemoved\"><arg type=\"o\"/><arg type=\"as\"/></signal>" },
		{ MODEM_PATH, IF_MODEM, "<method name=\"Enable\"><arg type=\"b\" direction=\"in\"/></method>"
		  "<method name=\"SetPowerState\"><arg type=\"u\" direction=\"in\"/></method>"
		  "<method name=\"ListBearers\"><arg type=\"ao\" direction=\"out\"/></method>"
		  "<method name=\"GetCellInfo\"><arg type=\"aa{sv}\" direction=\"out\"/></method>"
		  "<signal name=\"StateChanged\"><arg type=\"i\"/><arg type=\"i\"/><arg type=\"u\"/></signal>" },
		{ MODEM_PATH, IF_3GPP, "" },
		{ MODEM_PATH, IF_VOICE, "<method name=\"ListCalls\"><arg type=\"ao\" direction=\"out\"/></method>"
		  "<method name=\"CreateCall\"><arg type=\"a{sv}\" direction=\"in\"/><arg type=\"o\" direction=\"out\"/></method>"
		  "<method name=\"DeleteCall\"><arg type=\"o\" direction=\"in\"/></method>"
		  "<method name=\"HangupAll\"/><method name=\"HoldAndAccept\"/><method name=\"HangupAndAccept\"/>"
		  "<method name=\"Transfer\"/>"
		  "<method name=\"CallWaitingQuery\"><arg type=\"b\" direction=\"out\"/></method>"
		  "<method name=\"CallWaitingSetup\"><arg type=\"b\" direction=\"in\"/></method>"
		  "<signal name=\"CallAdded\"><arg type=\"o\"/></signal><signal name=\"CallDeleted\"><arg type=\"o\"/></signal>" },
		{ MODEM_PATH, IF_MSG, "<method name=\"List\"><arg type=\"ao\" direction=\"out\"/></method>"
		  "<method name=\"Delete\"><arg type=\"o\" direction=\"in\"/></method>"
		  "<method name=\"Create\"><arg type=\"a{sv}\" direction=\"in\"/><arg type=\"o\" direction=\"out\"/></method>"
		  "<method name=\"SetDefaultStorage\"><arg type=\"u\" direction=\"in\"/></method>"
		  "<signal name=\"Added\"><arg type=\"o\"/><arg type=\"b\"/></signal><signal name=\"Deleted\"><arg type=\"o\"/></signal>" },
		{ SIM_PATH, IF_SIM, "" },
		{ A13_PATH, A13_IFACE, "<method name=\"SetSpeaker\"><arg type=\"b\" direction=\"in\"/></method>"
		  "<method name=\"SetMute\"><arg type=\"b\" direction=\"in\"/></method>"
		  "<method name=\"SetScreen\"><arg type=\"b\" direction=\"in\"/></method>" },
	};
	int any = 0;
	for (unsigned i = 0; i < sizeof t / sizeof t[0]; i++)
		if (!strcmp(path, t[i].path) && (exported || strcmp(path, MODEM_PATH)) &&
		    (exported || strcmp(path, SIM_PATH))) {
			any = 1;
			o += snprintf(xml + o, sizeof xml - o, "<interface name=\"%s\">%s%s</interface>", t[i].iface,
				      t[i].methods, intro_props(path, t[i].iface, tmp, sizeof tmp));
		}
	if (call_by_path(path)) {
		any = 1;
		o += snprintf(xml + o, sizeof xml - o, "<interface name=\"%s\"><method name=\"Start\"/><method name=\"Accept\"/>"
			      "<method name=\"Hangup\"/><method name=\"SendDtmf\"><arg type=\"s\" direction=\"in\"/></method>"
			      "<signal name=\"StateChanged\"><arg type=\"i\"/><arg type=\"i\"/><arg type=\"u\"/></signal>%s</interface>",
			      IF_CALL, intro_props(path, IF_CALL, tmp, sizeof tmp));
	}
	if (sms_by_path(path)) {
		any = 1;
		o += snprintf(xml + o, sizeof xml - o, "<interface name=\"%s\"><method name=\"Send\"/>%s</interface>",
			      IF_SMS, intro_props(path, IF_SMS, tmp, sizeof tmp));
	}
	if (any)
		o += snprintf(xml + o, sizeof xml - o, "<interface name=\"%s\"><method name=\"Get\"><arg type=\"s\" direction=\"in\"/>"
			      "<arg type=\"s\" direction=\"in\"/><arg type=\"v\" direction=\"out\"/></method>"
			      "<method name=\"GetAll\"><arg type=\"s\" direction=\"in\"/><arg type=\"a{sv}\" direction=\"out\"/></method>"
			      "<signal name=\"PropertiesChanged\"><arg type=\"s\"/><arg type=\"a{sv}\"/><arg type=\"as\"/></signal></interface>",
			      IF_PROPS);
	/* children */
	if (!strcmp(path, "/"))
		o += snprintf(xml + o, sizeof xml - o, "<node name=\"org\"/>");
	else if (!strcmp(path, "/org"))
		o += snprintf(xml + o, sizeof xml - o, "<node name=\"freedesktop\"/><node name=\"a13\"/>");
	else if (!strcmp(path, "/org/a13"))
		o += snprintf(xml + o, sizeof xml - o, "<node name=\"Telephony\"/>");
	else if (!strcmp(path, "/org/freedesktop"))
		o += snprintf(xml + o, sizeof xml - o, "<node name=\"ModemManager1\"/>");
	else if (!strcmp(path, MM_PATH)) {
		if (exported)
			o += snprintf(xml + o, sizeof xml - o, "<node name=\"Modem\"/><node name=\"SIM\"/>");
		for (int i = 0; i < NCALLS; i++)
			if (calls[i].used) {
				o += snprintf(xml + o, sizeof xml - o, "<node name=\"Call\"/>");
				break;
			}
		for (int i = 0; i < NSMS; i++)
			if (smss[i].used) {
				o += snprintf(xml + o, sizeof xml - o, "<node name=\"SMS\"/>");
				break;
			}
	} else if (!strcmp(path, MM_PATH "/Modem") && exported)
		o += snprintf(xml + o, sizeof xml - o, "<node name=\"0\"/>");
	else if (!strcmp(path, MM_PATH "/SIM") && exported)
		o += snprintf(xml + o, sizeof xml - o, "<node name=\"0\"/>");
	else if (!strcmp(path, MM_PATH "/Call")) {
		for (int i = 0; i < NCALLS; i++)
			if (calls[i].used)
				o += snprintf(xml + o, sizeof xml - o, "<node name=\"%u\"/>", calls[i].n);
	} else if (!strcmp(path, MM_PATH "/SMS")) {
		for (int i = 0; i < NSMS && o < sizeof xml - 64; i++)
			if (smss[i].used)
				o += snprintf(xml + o, sizeof xml - o, "<node name=\"%u\"/>", smss[i].n);
	}
	if (o < sizeof xml - 16)
		snprintf(xml + o, sizeof xml - o, "</node>\n");
	struct dmsg_out out;
	dbus_reply_begin(&bus, &out, m, "s");
	dw_str(&out.w, xml);
	dbus_send(&bus, &out);
}

static int private_path(const char *path)
{
	return call_by_path(path) || sms_by_path(path);
}

static void on_call(const struct dmsg *m)
{
	const char *path = m->path ? m->path : "", *iface = m->iface ? m->iface : "", *mb = m->member ? m->member : "";
	struct dr r = m->body;
	if (!strcmp(iface, "org.freedesktop.DBus.Introspectable") && !strcmp(mb, "Introspect")) {
		introspect(m);
		return;
	}
	if (!strcmp(iface, "org.freedesktop.DBus.Peer")) {
		if (!strcmp(mb, "Ping"))
			dbus_reply_empty(&bus, m);
		else
			dbus_reply_error(&bus, m, "org.freedesktop.DBus.Error.UnknownMethod", "no");
		return;
	}
	if (!strcmp(iface, IF_PROPS)) {
		if (private_path(path) && !allowed(m)) {
			dbus_reply_error(&bus, m, ERR_UNAUTHORIZED, "not for this user");
			return;
		}
		const char *pif = dr_str(&r);
		if (!strcmp(mb, "GetAll")) {
			struct dmsg_out o;
			dbus_reply_begin(&bus, &o, m, "a{sv}");
			struct dmark a = dw_abegin(&o.w, 8);
			struct pctx p = { &o.w, NULL, 0, 0 };
			int ok = props(path, pif, &p);
			dw_aend(&o.w, a);
			if (!ok) {
				free(o.w.b);
				dbus_reply_error(&bus, m, "org.freedesktop.DBus.Error.UnknownInterface", "no such interface");
				return;
			}
			dbus_send(&bus, &o);
		} else if (!strcmp(mb, "Get")) {
			const char *name = dr_str(&r);
			struct dmsg_out o;
			dbus_reply_begin(&bus, &o, m, "v");
			struct pctx p = { &o.w, name, 1, 0 };
			props(path, pif, &p);
			if (!p.found) {
				free(o.w.b);
				dbus_reply_error(&bus, m, "org.freedesktop.DBus.Error.UnknownProperty", "no such property");
				return;
			}
			dbus_send(&bus, &o);
		} else
			dbus_reply_error(&bus, m, "org.freedesktop.DBus.Error.PropertyReadOnly", "read only");
		return;
	}
	if (!strcmp(path, MM_PATH) && !strcmp(iface, IF_OM) && !strcmp(mb, "GetManagedObjects")) {
		managed_objects(m);
		return;
	}
	if (!strcmp(path, MM_PATH) && !strcmp(iface, MM_NAME)) {
		if (!strcmp(mb, "ScanDevices") || !strcmp(mb, "SetLogging"))
			dbus_reply_empty(&bus, m);
		else
			dbus_reply_error(&bus, m, ERR_UNSUPPORTED, "not supported");
		return;
	}
	/*
	 * reads that give only object paths (and "no call waiting"), for
	 * everyone (as ModemManager): WirePlumber (calls' audio), Calls and
	 * Chatty list at start, also in the greeter's session
	 */
	if (exported && !strcmp(path, MODEM_PATH) &&
	    ((!strcmp(iface, IF_VOICE) && (!strcmp(mb, "ListCalls") || !strcmp(mb, "CallWaitingQuery"))) ||
	     (!strcmp(iface, IF_MSG) && !strcmp(mb, "List")) ||
	     (!strcmp(iface, IF_MODEM) && (!strcmp(mb, "ListBearers") || !strcmp(mb, "GetCellInfo"))))) {
		if (!strcmp(iface, IF_VOICE))
			voice_method(m);
		else if (!strcmp(iface, IF_MSG))
			msg_method(m);
		else
			modem_method(m);
		return;
	}
	/* everything else changes something */
	if (!allowed(m)) {
		dbus_reply_error(&bus, m, ERR_UNAUTHORIZED, "not for this user");
		return;
	}
	if (!strcmp(path, A13_PATH) && !strcmp(iface, A13_IFACE)) {
		a13_method(m);
		return;
	}
	if (!exported && (!strcmp(path, MODEM_PATH) || !strcmp(path, SIM_PATH))) {
		dbus_reply_error(&bus, m, "org.freedesktop.DBus.Error.UnknownObject", "the modem is not there");
		return;
	}
	if (!strcmp(path, MODEM_PATH) && !strcmp(iface, IF_VOICE))
		voice_method(m);
	else if (!strcmp(path, MODEM_PATH) && !strcmp(iface, IF_MSG))
		msg_method(m);
	else if (!strcmp(path, MODEM_PATH) && !strcmp(iface, IF_MODEM))
		modem_method(m);
	else if (call_by_path(path) && !strcmp(iface, IF_CALL))
		call_method(m, call_by_path(path));
	else if (sms_by_path(path) && !strcmp(iface, IF_SMS))
		sms_method(m, sms_by_path(path));
	else
		dbus_reply_error(&bus, m, ERR_UNSUPPORTED, "not supported");
}

/* a client gone: the outgoing calls it created and never started go too */
static void name_owner_changed(const struct dmsg *m)
{
	struct dr r = m->body;
	const char *name = dr_str(&r);
	dr_str(&r);
	const char *new_owner = dr_str(&r);
	if (r.err || name[0] != ':' || new_owner[0])
		return;
	for (int i = 0; i < NCALLS; i++)
		if (calls[i].used && calls[i].dir == 2 && calls[i].state == CS_UNKNOWN &&
		    !strcmp(calls[i].owner, name)) {
			say("call %u: its client left before starting it, dropped", calls[i].n);
			call_delete(&calls[i]);
		}
}

/* ---- the loop ---- */

static volatile sig_atomic_t stop;
static void on_term(int s) { (void)s; stop = 1; }

int main(int argc, char **argv)
{
	const char *which = "system";
	for (int i = 1; i < argc; i++) {
		if (!strcmp(argv[i], "-v"))
			verbose = 1;
		else if (!strcmp(argv[i], "--session")) {
			which = "session";
			session_bus_test = 1;
		}
	}
	setvbuf(stderr, NULL, _IOLBF, 0);
	signal(SIGTERM, on_term);
	signal(SIGINT, on_term);
	signal(SIGPIPE, SIG_IGN);
	if (dbus_open(&bus, which) < 0) {
		say("no %s bus", which);
		return 1;
	}
	/*
	 * a13-ril first, then the name: a client that sees the name appear
	 * finds the modem in GetManagedObjects. An InterfacesAdded right after
	 * the name appeared reaches GDBus's object manager client before it
	 * knows the new owner: it makes the object's proxies without one, and
	 * their calls then go to the bus itself (WirePlumber: "Method
	 * ListCalls ... doesn't exist" after a restart of a13-mm). Up to 3 s for
	 * a13-ril's socket, then up to 2 s for its state (sync).
	 */
	for (long t0 = now_ms(); ril < 0 && now_ms() - t0 < 3000;) {
		ril_connect();
		if (ril < 0)
			usleep(200000);
	}
	for (long t0 = now_ms(); ril >= 0 && now_ms() - t0 < 2000;) {
		struct pollfd p = { ril, POLLIN, 0 };
		if (poll(&p, 1, exported ? 300 : 500) <= 0) {
			if (exported)
				break;	/* the state is in: quiet for 0.3 s */
			continue;
		}
		ril_read();
	}
	if (dbus_request_name(&bus, MM_NAME) < 0) {
		say("the name %s is taken (is ModemManager running?)", MM_NAME);
		return 1;
	}
	say("on the %s bus as %s", which, MM_NAME);
	if (dbus_add_match(&bus, "type='signal',sender='org.freedesktop.DBus',interface='org.freedesktop.DBus',"
			   "member='NameOwnerChanged',path='/org/freedesktop/DBus'") < 0)
		say("no NameOwnerChanged match: calls of clients that left go after %d s", UNSTARTED_MS / 1000);
	long last_try = 0;
	while (!stop) {
		long t = now_ms();
		if (ril < 0 && t - last_try >= 2000) {
			last_try = t;
			ril_connect();
		}
		/* calls over for a minute that no app deleted */
		for (int i = 0; i < NCALLS; i++)
			if (calls[i].used && calls[i].state == CS_TERMINATED && t - calls[i].ended_ms > 60000)
				call_delete(&calls[i]);
		/* an outgoing call created and not started in time: the app lost it */
		for (int i = 0; i < NCALLS; i++)
			if (calls[i].used && calls[i].dir == 2 && calls[i].state == CS_UNKNOWN &&
			    t - calls[i].created_ms > UNSTARTED_MS) {
				say("call %u: not started in %d s, dropped", calls[i].n, UNSTARTED_MS / 1000);
				call_delete(&calls[i]);
			}
		/*
		 * Send() answered within 20 s: GDBus clients (Chatty through
		 * libmm-glib) give up after 25 s and show an error. a13-ril
		 * decides each part within 15 s; a long message may take longer:
		 * the app is told it went, the state follows a13-ril's result.
		 */
		for (int i = 0; i < NSMS; i++) {
			struct sms *s = &smss[i];
			if (s->used && s->tag && !s->replied && t - s->send_ms > SEND_REPLY_MS) {
				struct dmsg sm = { 0 };
				sm.sender = s->send_to;
				sm.serial = s->send_serial;
				dbus_reply_empty(&bus, &sm);
				s->replied = 1;
				say("sms %u: still sending after %d s, the app is told it went", s->n, SEND_REPLY_MS / 1000);
			}
		}
		struct dmsg m;
		int k;
		while ((k = dbus_next(&bus, &m)) > 0) {
			if (m.type == DBUS_CALL)
				on_call(&m);
			else if (m.type == DBUS_SIGNAL && m.member && !strcmp(m.member, "NameOwnerChanged") &&
				 m.sender && !strcmp(m.sender, "org.freedesktop.DBus"))
				name_owner_changed(&m);
			dmsg_free(&m);
		}
		if (k < 0) {
			say("the bus is gone");
			return 1;
		}
		/* a wake-up each second only while a timer above may be due */
		int busy = 0;
		for (int i = 0; i < NCALLS; i++)
			busy |= calls[i].used && (calls[i].state == CS_TERMINATED || calls[i].state == CS_UNKNOWN);
		for (int i = 0; i < NSMS; i++)
			busy |= smss[i].used && smss[i].tag && !smss[i].replied;
		struct pollfd p[2] = { { bus.fd, POLLIN, 0 }, { ril, POLLIN, 0 } };
		int n = poll(p, ril >= 0 ? 2 : 1, ril < 0 ? 2000 : busy ? 1000 : 30000);
		if (n < 0 && errno != EINTR)
			return 1;
		if (ril >= 0 && (p[1].revents & (POLLIN | POLLHUP | POLLERR)))
			ril_read();
	}
	return 0;
}

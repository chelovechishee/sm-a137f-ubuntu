// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * a13-callaudio: callaudiod's D-Bus service (org.mobian_project.CallAudio
 * on the session bus) for the SM-A137F, so that GNOME Calls' loudspeaker
 * and mute buttons work. A call's voice does not go through PipeWire here:
 * a13-speechd (started by a13-ril) routes the modem's PCM to the earpiece
 * or the loudspeaker. So this only passes the user's choice on to a13-mm
 * (org.a13.Telephony1 on the system bus), which tells a13-ril:
 *   SelectMode(u)     1 call, 0 default: back to the earpiece, unmuted
 *   EnableSpeaker(b)  the loudspeaker or the earpiece (a13-speechd moves)
 *   MuteMic(b)        the uplink muted in the modem (a13-speechd)
 * and the properties AudioMode, SpeakerState, MicState (0 off, 1 on).
 * It also follows the screen (mutter's DisplayConfig PowerSaveMode) and
 * passes on/off to a13-mm, for the modem (fewer reports while off).
 *
 *   a13-callaudio [-v]   (a user service in the GNOME session)
 */
#include "a13-dbus.h"
#include <signal.h>

#define CA_NAME "org.mobian_project.CallAudio"
#define CA_PATH "/org/mobian_project/CallAudio"
#define IF_PROPS "org.freedesktop.DBus.Properties"

static struct dbus ses, sys;
static int have_sys;
static int verbose;
static uint32_t mode, spk, mic = 1;	/* default mode, earpiece, microphone on */

static void say(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void say(const char *fmt, ...)
{
	va_list a;
	va_start(a, fmt);
	fputs("a13-callaudio: ", stderr);
	vfprintf(stderr, fmt, a);
	fputc('\n', stderr);
	va_end(a);
}

/* a call to a13-mm: 0 done */
static int a13(const char *member, int on)
{
	if (!have_sys) {
		if (dbus_open(&sys, getenv("A13_TEST_BUS") ? getenv("A13_TEST_BUS") : "system") < 0)
			return -1;
		have_sys = 1;
	}
	struct dmsg_out o;
	uint32_t serial = dbus_serial(&sys);
	dmsg_begin(&o, DBUS_CALL, 0, serial, "/org/a13/Telephony", "org.a13.Telephony1", member,
		   "org.freedesktop.ModemManager1", NULL, 0, "b");
	dw_bool(&o.w, on);
	struct dmsg r;
	if (dbus_call(&sys, &o, serial, &r, 3000) < 0) {
		say("%s: a13-mm did not answer", member);
		close(sys.fd);
		have_sys = 0;
		return -1;
	}
	int ok = r.type == DBUS_RETURN;
	if (!ok)
		say("%s: %s", member, r.errname ? r.errname : "error");
	dmsg_free(&r);
	return ok ? 0 : -1;
}

static void prop(struct dw *w, const char *name, uint32_t v, int get)
{
	if (get)
		dw_sig(w, "u");
	else
		dw_entry(w, name, "u");
	dw_u32(w, v);
}

static void changed(const char *name, uint32_t v)
{
	struct dmsg_out o;
	dbus_signal_begin(&ses, &o, CA_PATH, IF_PROPS, "PropertiesChanged", "sa{sv}as");
	dw_str(&o.w, CA_NAME);
	struct dmark m = dw_abegin(&o.w, 8);
	prop(&o.w, name, v, 0);
	dw_aend(&o.w, m);
	dw_aend(&o.w, dw_abegin(&o.w, 4));
	dbus_send(&ses, &o);
}

static void reply_b(const struct dmsg *m, int b)
{
	if (m->flags & DBUS_NO_REPLY)
		return;
	struct dmsg_out o;
	dbus_reply_begin(&ses, &o, m, "b");
	dw_bool(&o.w, b);
	dbus_send(&ses, &o);
}

static const char intro[] =
	"<!DOCTYPE node PUBLIC \"-//freedesktop//DTD D-BUS Object Introspection 1.0//EN\" "
	"\"http://www.freedesktop.org/standards/dbus/1.0/introspect.dtd\">\n<node>"
	"<interface name=\"org.mobian_project.CallAudio\">"
	"<method name=\"SelectMode\"><arg direction=\"in\" name=\"mode\" type=\"u\"/><arg direction=\"out\" name=\"success\" type=\"b\"/></method>"
	"<method name=\"EnableSpeaker\"><arg direction=\"in\" name=\"enable\" type=\"b\"/><arg direction=\"out\" name=\"success\" type=\"b\"/></method>"
	"<method name=\"MuteMic\"><arg direction=\"in\" name=\"mute\" type=\"b\"/><arg direction=\"out\" name=\"success\" type=\"b\"/></method>"
	"<property name=\"AudioMode\" type=\"u\" access=\"read\"/><property name=\"SpeakerState\" type=\"u\" access=\"read\"/>"
	"<property name=\"MicState\" type=\"u\" access=\"read\"/></interface>"
	"<interface name=\"org.freedesktop.DBus.Properties\"><method name=\"Get\"><arg type=\"s\" direction=\"in\"/>"
	"<arg type=\"s\" direction=\"in\"/><arg type=\"v\" direction=\"out\"/></method><method name=\"GetAll\">"
	"<arg type=\"s\" direction=\"in\"/><arg type=\"a{sv}\" direction=\"out\"/></method>"
	"<signal name=\"PropertiesChanged\"><arg type=\"s\"/><arg type=\"a{sv}\"/><arg type=\"as\"/></signal></interface>"
	"<interface name=\"org.freedesktop.DBus.Introspectable\"><method name=\"Introspect\"><arg type=\"s\" direction=\"out\"/></method></interface>"
	"</node>\n";

static void on_call(const struct dmsg *m)
{
	const char *iface = m->iface ? m->iface : "", *mb = m->member ? m->member : "";
	struct dr r = m->body;
	if (!m->path || strcmp(m->path, CA_PATH)) {
		if (!strcmp(mb, "Introspect")) {
			struct dmsg_out o;
			dbus_reply_begin(&ses, &o, m, "s");
			dw_str(&o.w, "<node><node name=\"org\"/></node>");
			dbus_send(&ses, &o);
		} else
			dbus_reply_error(&ses, m, "org.freedesktop.DBus.Error.UnknownObject", "no such object");
		return;
	}
	if (!strcmp(mb, "Introspect")) {
		struct dmsg_out o;
		dbus_reply_begin(&ses, &o, m, "s");
		dw_str(&o.w, intro);
		dbus_send(&ses, &o);
	} else if (!strcmp(iface, IF_PROPS) && !strcmp(mb, "GetAll")) {
		struct dmsg_out o;
		dbus_reply_begin(&ses, &o, m, "a{sv}");
		struct dmark a = dw_abegin(&o.w, 8);
		prop(&o.w, "AudioMode", mode, 0);
		prop(&o.w, "SpeakerState", spk, 0);
		prop(&o.w, "MicState", mic, 0);
		dw_aend(&o.w, a);
		dbus_send(&ses, &o);
	} else if (!strcmp(iface, IF_PROPS) && !strcmp(mb, "Get")) {
		dr_str(&r);
		const char *n = dr_str(&r);
		uint32_t v = !strcmp(n, "AudioMode") ? mode : !strcmp(n, "SpeakerState") ? spk :
			     !strcmp(n, "MicState") ? mic : 0xffffffffu;
		if (v == 0xffffffffu) {
			dbus_reply_error(&ses, m, "org.freedesktop.DBus.Error.UnknownProperty", "no such property");
			return;
		}
		struct dmsg_out o;
		dbus_reply_begin(&ses, &o, m, "v");
		prop(&o.w, n, v, 1);
		dbus_send(&ses, &o);
	} else if (!strcmp(mb, "SelectMode")) {
		uint32_t want = dr_u32(&r);
		if (r.err || want > 1) {
			dbus_reply_error(&ses, m, "org.freedesktop.DBus.Error.InvalidArgs", "mode 0 or 1");
			return;
		}
		int ok = 1;
		if (want == 0) {	/* the call is over: the next one starts as usual */
			if (spk)
				ok &= a13("SetSpeaker", 0) == 0;
			if (!mic)
				ok &= a13("SetMute", 0) == 0;
			if (spk) {
				spk = 0;
				changed("SpeakerState", spk);
			}
			if (!mic) {
				mic = 1;
				changed("MicState", mic);
			}
		}
		if (want != mode) {
			mode = want;
			changed("AudioMode", mode);
		}
		if (verbose)
			say("mode %u", mode);
		reply_b(m, ok);
	} else if (!strcmp(mb, "EnableSpeaker")) {
		int on = dr_u32(&r) != 0;
		int ok = a13("SetSpeaker", on) == 0;
		if (ok && (uint32_t)on != spk) {
			spk = on;
			changed("SpeakerState", spk);
		}
		say("loudspeaker %s%s", on ? "on" : "off", ok ? "" : " (failed)");
		reply_b(m, ok);
	} else if (!strcmp(mb, "MuteMic")) {
		int mute = dr_u32(&r) != 0;
		int ok = a13("SetMute", mute) == 0;
		if (ok && (uint32_t)!mute != mic) {
			mic = !mute;
			changed("MicState", mic);
		}
		say("microphone %s%s", mute ? "muted" : "on", ok ? "" : " (failed)");
		reply_b(m, ok);
	} else
		dbus_reply_error(&ses, m, "org.freedesktop.DBus.Error.UnknownMethod", "no such method");
}

/* mutter's PowerSaveMode: 0 on, anything else off */
static int screen = -1;

static void screen_is(int on)
{
	if (on == screen)
		return;
	screen = on;
	if (verbose)
		say("screen %s", on ? "on" : "off");
	a13("SetScreen", on);
}

static void on_signal_msg(const struct dmsg *m)
{
	if (!m->member || strcmp(m->member, "PropertiesChanged") || !m->path ||
	    strcmp(m->path, "/org/gnome/Mutter/DisplayConfig"))
		return;
	struct dr r = m->body;
	if (strcmp(dr_str(&r), "org.gnome.Mutter.DisplayConfig"))
		return;
	uint32_t len = dr_u32(&r);
	dr_align(&r, 8);
	size_t end = r.pos + len;
	while (!r.err && r.pos < end && end <= r.end) {
		dr_align(&r, 8);
		const char *k = dr_str(&r);
		const char *vs = dr_sig(&r);
		if (r.err)
			return;
		if (!strcmp(k, "PowerSaveMode") && !strcmp(vs, "i"))
			screen_is(dr_u32(&r) == 0);
		else
			dr_skip(&r, &vs, 0);
	}
}

static void screen_initial(void)
{
	struct dmsg_out o;
	uint32_t serial = dbus_serial(&ses);
	dmsg_begin(&o, DBUS_CALL, 0, serial, "/org/gnome/Mutter/DisplayConfig", IF_PROPS, "Get",
		   "org.gnome.Mutter.DisplayConfig", NULL, 0, "ss");
	dw_str(&o.w, "org.gnome.Mutter.DisplayConfig");
	dw_str(&o.w, "PowerSaveMode");
	struct dmsg r;
	if (dbus_call(&ses, &o, serial, &r, 3000) < 0)
		return;
	if (r.type == DBUS_RETURN && !strcmp(r.sig, "v")) {
		const char *vs = dr_sig(&r.body);
		if (!strcmp(vs, "i"))
			screen_is(dr_u32(&r.body) == 0);
	}
	dmsg_free(&r);
}

static volatile sig_atomic_t stop;
static void on_term(int s) { (void)s; stop = 1; }

int main(int argc, char **argv)
{
	verbose = argc > 1 && !strcmp(argv[1], "-v");
	setvbuf(stderr, NULL, _IOLBF, 0);
	signal(SIGTERM, on_term);
	signal(SIGINT, on_term);
	signal(SIGPIPE, SIG_IGN);
	if (dbus_open(&ses, "session") < 0) {
		say("no session bus");
		return 1;
	}
	if (dbus_request_name(&ses, CA_NAME) < 0) {
		say("%s is taken (is callaudiod running?)", CA_NAME);
		return 1;
	}
	dbus_add_match(&ses, "type='signal',interface='org.freedesktop.DBus.Properties',member='PropertiesChanged',"
			     "path='/org/gnome/Mutter/DisplayConfig'");
	screen_initial();
	say("on the session bus as %s", CA_NAME);
	while (!stop) {
		struct dmsg m;
		int k;
		while ((k = dbus_next(&ses, &m)) > 0) {
			if (m.type == DBUS_CALL)
				on_call(&m);
			else if (m.type == DBUS_SIGNAL)
				on_signal_msg(&m);
			dmsg_free(&m);
		}
		if (k < 0)
			return 1;
		/* the system bus: only answers come there; drain what else does */
		if (have_sys) {
			struct dmsg s;
			while (sys.qn && dbus_next(&sys, &s) > 0)
				dmsg_free(&s);
		}
		struct pollfd p[2] = { { ses.fd, POLLIN, 0 }, { have_sys ? sys.fd : -1, POLLIN, 0 } };
		if (poll(p, 2, -1) < 0 && errno != EINTR)
			return 1;
		if (have_sys && (p[1].revents & (POLLIN | POLLHUP | POLLERR))) {
			struct dmsg s;
			int r;
			while ((r = dbus_next(&sys, &s)) > 0)
				dmsg_free(&s);
			if (r < 0) {
				close(sys.fd);
				have_sys = 0;
			}
		}
	}
	return 0;
}

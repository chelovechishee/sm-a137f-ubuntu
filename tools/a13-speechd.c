// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * a13-speechd: the voice of a call on the SM-A137F, for as long as it runs.
 * MediaTek's audio HAL does this on Android; this does the same steps, as
 * recorded from the HAL in a call on Samsung's kernel (see README), with
 * the mainline sound card's names (sound/soc/mediatek/mt8183, the
 * MT6768's machine driver mt6768-mt6358):
 *   0. what the modem sent since the last run is read first: at its
 *      "MD alive" (0xafa0, sent once at its boot; the kernel keeps it for
 *      us) the speech share memory (/dev/ccci_raw_audio) is laid out as
 *      the HAL lays it out (a header, then the parameter, AP-data and
 *      MD-data areas) and the message acknowledged (0x2fa0), as the HAL
 *      does at its start
 *   1. the layout is made too whenever it is not there, and the speech
 *      parameters go in if this phone has them
 *   2. the AFE's mixer: the modem's PCM 2 to the codec's DAC (ADDA_DL) or
 *      to the loudspeaker's amplifier (I2S1), the ADC (ADDA_UL) to PCM 2;
 *      the main microphone (AIN0, and AIN2 on the right)
 *   3. the hostless speech PCM ("Hostless_Speech", found in
 *      /proc/asound/pcm) both ways, 48 kHz S16 stereo, period 1024, never
 *      stopping, as the HAL opens it (the modem is told "48 kHz" in
 *      SPH_ON): no data reaches memory, it only runs the back ends (PCM 2,
 *      ADDA, I2S1); its paths must be set before it opens (DPCM picks the
 *      back ends then)
 *   4. the earpiece (the codec's RCV) or the loudspeaker
 *   5. to the modem on /dev/ccci_aud: SPH_ON (0x2f20) with the speech info
 *      of a normal call, the downlink and uplink volumes; then the
 *      modem's messages: the network codec info (0xaf90, its text in the
 *      MD-data area, or in the message when the share memory is not used)
 *      read and acknowledged (0x2f90), "MD alive" acknowledged
 * On SIGTERM or SIGINT all of it goes back and SPH_OFF (0x2f21) is sent.
 * SIGUSR1 mutes the uplink (the microphone) in the modem (0x2f02, 1),
 * SIGUSR2 unmutes it (0x2f02, 0); "mute" as the second argument starts
 * muted.
 *
 * The voice moves mid-call when a line "speaker" or "earpiece" comes on
 * stdin (a13-ril's pipe). The modem's speech stays on: a SPH_OFF and
 * SPH_ON mid-call (the old way: a13-ril restarted us) left the call
 * silent both ways and it failed. As the stock audio HAL moves a call
 * (its call log, and the order read in its library): the downlink and
 * the uplink muted in the modem (0x2f03, 0x2f02), the old output off,
 * the hostless PCMs stopped and closed, the paths changed, the PCMs
 * opened and started again, the new output on, the uplink gain of the
 * new output (0x2f01), then the speech mode set: the parameters written
 * again and the device change message 0x2f2b (the same speech info
 * payload as SPH_ON; answered 0xaf2b),
 * then both unmuted (the microphone as the user left it).
 *
 * The levels are /etc/a13-speech.conf's (read at every start; key=value,
 * # comments; A13_SPEECH_CONF names another file), else the defaults:
 *   earpiece_pga=3      the codec's preamplifier ("PGA Volume" 0..4 =
 *                       0..24 dB) in the earpiece mode
 *   earpiece_ul=44      the modem's uplink digital gain (0x2f01) in
 *                       0.25 dB (44 = 11 dB)
 *   earpiece_volume=10  "Handset Volume" (0..18 = -10..+8 dB; 10 = 0 dB)
 *   speaker_pga=4, speaker_ul=44, speaker_volume=172 ("Speaker Volume",
 *                       0.5 dB steps, 172 = -4 dB)
 *   dev_change=1        send 0x2f2b after a move (0: the modem is told
 *                       nothing)
 * The vendor's handset level (SpeechVol "NB,RCV" ul_gain 19 dB, split by
 * VolumeGainMapUL into the preamplifier and the modem: the HAL's log
 * shows Audio_PGA1/2_Setting 2 = 12 dB and 0x2f01 0x2c) is
 * earpiece_pga=2, earpiece_ul=44: quiet for the other side, so the
 * default is 6 dB more in the codec. In the loudspeaker mode the mouth is
 * far: 24 dB.
 * The speech parameters of an output: /var/lib/a13-speech/sph_param-
 * speaker.bin for the loudspeaker if present, else sph_param.bin (the
 * handset's) for both.
 * Every mixer element is looked up by name; a missing one is logged and
 * skipped (the loudspeaker in a call needs the kernel's hostless routes to
 * I2S1).
 *
 * With A13_SPEECH_DIAG=1 in the environment, or /run/a13-speech.diag
 * present, the call's state is dumped to
 * /run/a13-speech-diag.txt 3 s after speech on and every 20 s after: the
 * PCMs, the DPCM back ends, the AFE's registers (the kernel's debugfs
 * "hw_regs"), PCM 2's FIFO overrun and sync glitch bits cleared and
 * watched for 100 ms (debugfs "pcm2_fifo": live or left over; so each
 * later dump's hw_regs shows what was set since the one before), the DAPM
 * widgets that are on (and PCM 2's), the call's mixer elements and the
 * share memory's header. Long digit runs are masked; the speech
 * parameters themselves are never dumped.
 *
 *   a13-speechd [earpiece|speaker] [mute]   (route lines on stdin)
 */
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <glob.h>
#include <poll.h>
#include <signal.h>
#include <sound/asound.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

static int ctl = -1, aud = -1, pcm_c = -1, pcm_p = -1;
static int card, dev;
static volatile sig_atomic_t stop;
static FILE *diag;

static void say(const char *m) { fprintf(stderr, "a13-speechd: %s\n", m); }

/* ---- the diagnostic dump: every line through the mask ---- */

/* runs of 9 or more digits (numbers, identifiers) become <m> */
static void dput(const char *s)
{
	char out[1024];
	size_t o = 0;
	while (*s && o < sizeof out - 4) {
		size_t n = strspn(s, "0123456789");
		if (n >= 9) {
			memcpy(out + o, "<m>", 3);
			o += 3;
			s += n;
		} else if (n) {
			while (n-- && o < sizeof out - 4)
				out[o++] = *s++;
		} else {
			out[o++] = *s++;
		}
	}
	out[o] = 0;
	fputs(out, diag);
}

static void dprint(const char *fmt, ...)
{
	char l[1024];
	va_list ap;
	va_start(ap, fmt);
	vsnprintf(l, sizeof l, fmt, ap);
	va_end(ap);
	dput(l);
}

/* a small text file, all of it (or its first line only) */
static void dfile(const char *path, int first_line)
{
	char l[512];
	FILE *f = fopen(path, "r");
	dprint("== %s\n", path);
	if (!f) {
		dprint("(%s)\n", strerror(errno));
		return;
	}
	while (fgets(l, sizeof l, f)) {
		dput(l);
		if (first_line)
			break;
	}
	fclose(f);
}

/* ---- the mixer ---- */

static int mixer_find(const char *name, struct snd_ctl_elem_info *info, int quiet)
{
	memset(info, 0, sizeof *info);
	info->id.iface = SNDRV_CTL_ELEM_IFACE_MIXER;
	snprintf((char *)info->id.name, sizeof info->id.name, "%s", name);
	if (ioctl(ctl, SNDRV_CTL_IOCTL_ELEM_INFO, info) < 0) {
		if (!quiet)
			fprintf(stderr, "a13-speechd: no mixer element '%s'\n", name);
		return -1;
	}
	return 0;
}

/*
 * A mixer element by name: an integer or boolean (both channels), or an
 * enumerated one by its item's text.
 */
static int mixer_set(const char *name, long value, const char *item)
{
	struct snd_ctl_elem_info info;
	struct snd_ctl_elem_value v;
	if (mixer_find(name, &info, 0) < 0)
		return -1;
	if (item) {
		if (info.type != SNDRV_CTL_ELEM_TYPE_ENUMERATED) {
			fprintf(stderr, "a13-speechd: '%s' is not enumerated\n", name);
			return -1;
		}
		unsigned n = info.value.enumerated.items, i;
		for (i = 0; i < n; i++) {
			struct snd_ctl_elem_info e = info;
			e.value.enumerated.item = i;
			if (ioctl(ctl, SNDRV_CTL_IOCTL_ELEM_INFO, &e) == 0 &&
			    !strcmp(e.value.enumerated.name, item))
				break;
		}
		if (i == n) {
			fprintf(stderr, "a13-speechd: '%s' has no item '%s'\n", name, item);
			return -1;
		}
		value = i;
	}
	memset(&v, 0, sizeof v);
	v.id = info.id;
	for (unsigned i = 0; i < info.count && i < 2; i++) {
		if (info.type == SNDRV_CTL_ELEM_TYPE_ENUMERATED)
			v.value.enumerated.item[i] = (unsigned)value;
		else
			v.value.integer.value[i] = value;
	}
	if (ioctl(ctl, SNDRV_CTL_IOCTL_ELEM_WRITE, &v) < 0) {
		fprintf(stderr, "a13-speechd: '%s' = %ld: %s\n", name, value, strerror(errno));
		return -1;
	}
	return 0;
}

static int mixer(const char *name, long value) { return mixer_set(name, value, NULL); }
static int mixer_item(const char *name, const char *item) { return mixer_set(name, 0, item); }

/* an integer element's first value, or -1 */
static long mixer_get(const char *name)
{
	struct snd_ctl_elem_info info;
	struct snd_ctl_elem_value v;
	if (mixer_find(name, &info, 1) < 0 || info.type == SNDRV_CTL_ELEM_TYPE_ENUMERATED)
		return -1;
	memset(&v, 0, sizeof v);
	v.id = info.id;
	if (ioctl(ctl, SNDRV_CTL_IOCTL_ELEM_READ, &v) < 0)
		return -1;
	return v.value.integer.value[0];
}

/* what the call changes that others use too (PipeWire's playback, the
 * capture level): as it was before the call, at the end */
static const char *const kept_names[] = {
	"Speaker Switch", "Speaker Volume", "Earpiece Switch", "Handset Volume", "PGA Volume",
};
static long kept[sizeof kept_names / sizeof *kept_names];

static void mixer_keep(void)
{
	for (size_t i = 0; i < sizeof kept / sizeof *kept; i++)
		kept[i] = mixer_get(kept_names[i]);
}

static void mixer_restore(void)
{
	for (size_t i = 0; i < sizeof kept / sizeof *kept; i++)
		if (kept[i] >= 0)
			mixer(kept_names[i], kept[i]);
}

/* ---- the levels (/etc/a13-speech.conf) ---- */

static struct level {
	int pga;	/* "PGA Volume" 0..4 (6 dB steps) */
	int ul;		/* 0x2f01, 0.25 dB */
	int volume;	/* "Handset Volume" / "Speaker Volume" */
} lv[2] = {
	{ 3, 44, 10 },	/* the earpiece */
	{ 4, 44, 172 },	/* the loudspeaker */
};
static int dev_change = 1;

static void conf_read(void)
{
	const char *path = getenv("A13_SPEECH_CONF");
	char l[128], k[64];
	long v;
	FILE *f = fopen(path && *path ? path : "/etc/a13-speech.conf", "r");
	if (!f)
		return;
	while (fgets(l, sizeof l, f)) {
		if (l[0] == '#' || sscanf(l, " %63[a-z_] = %ld", k, &v) != 2)
			continue;
		int sp = !strncmp(k, "speaker_", 8);
		const char *w = sp ? k + 8 : !strncmp(k, "earpiece_", 9) ? k + 9 : NULL;
		if (w && !strcmp(w, "pga") && v >= 0 && v <= 4)
			lv[sp].pga = (int)v;
		else if (w && !strcmp(w, "ul") && v >= 0 && v <= 100)	/* 25 dB, the vendor's most */
			lv[sp].ul = (int)v;
		else if (w && !strcmp(w, "volume") && v >= 0 && v <= (sp ? 255 : 18))
			lv[sp].volume = (int)v;
		else if (!strcmp(k, "dev_change"))
			dev_change = v != 0;
		else
			fprintf(stderr, "a13-speechd: %s: '%s' not taken\n", path && *path ? path : "/etc/a13-speech.conf", k);
	}
	fclose(f);
}

/* for the dump: an element's value as it reads back */
static void mixer_show(const char *name)
{
	struct snd_ctl_elem_info info;
	struct snd_ctl_elem_value v;
	if (mixer_find(name, &info, 1) < 0) {
		dprint("  %s: (none)\n", name);
		return;
	}
	memset(&v, 0, sizeof v);
	v.id = info.id;
	if (ioctl(ctl, SNDRV_CTL_IOCTL_ELEM_READ, &v) < 0) {
		dprint("  %s: (%s)\n", name, strerror(errno));
		return;
	}
	if (info.type == SNDRV_CTL_ELEM_TYPE_ENUMERATED) {
		struct snd_ctl_elem_info e = info;
		e.value.enumerated.item = v.value.enumerated.item[0];
		if (ioctl(ctl, SNDRV_CTL_IOCTL_ELEM_INFO, &e) == 0)
			dprint("  %s: %s\n", name, e.value.enumerated.name);
		else
			dprint("  %s: item %u\n", name, v.value.enumerated.item[0]);
	} else {
		dprint("  %s: %ld%s%ld\n", name, v.value.integer.value[0],
		       info.count > 1 ? "," : "", info.count > 1 ? v.value.integer.value[1] : 0L);
	}
}

/* the card and device of the hostless speech PCM, from /proc/asound/pcm */
static int find_speech_pcm(void)
{
	char l[256];
	FILE *f = fopen("/proc/asound/pcm", "r");
	if (!f)
		return -1;
	int found = -1;
	while (found < 0 && fgets(l, sizeof l, f))
		if (sscanf(l, "%d-%d:", &card, &dev) == 2 && strstr(l, ": Hostless_Speech"))
			found = 0;
	fclose(f);
	return found;
}

/* ---- the PCMs ---- */

static void interval(struct snd_pcm_hw_params *p, int k, unsigned v)
{
	struct snd_interval *i = &p->intervals[k - SNDRV_PCM_HW_PARAM_FIRST_INTERVAL];
	i->min = i->max = v;
	i->integer = 1;
}

/* the PCM as the HAL sets it up; started separately */
static int pcm_open(const char *path)
{
	int fd = open(path, O_RDWR | O_CLOEXEC | O_NONBLOCK);	/* busy: fail, never wait */
	if (fd < 0) {
		perror(path);
		return -1;
	}
	struct snd_pcm_hw_params hp;
	memset(&hp, 0, sizeof hp);
	for (int k = 0; k <= SNDRV_PCM_HW_PARAM_LAST_MASK - SNDRV_PCM_HW_PARAM_FIRST_MASK; k++)
		memset(&hp.masks[k], 0xff, sizeof hp.masks[k]);
	for (int k = 0; k <= SNDRV_PCM_HW_PARAM_LAST_INTERVAL - SNDRV_PCM_HW_PARAM_FIRST_INTERVAL; k++)
		hp.intervals[k].max = ~0u;
	memset(&hp.masks[0], 0, sizeof hp.masks[0]);
	hp.masks[SNDRV_PCM_HW_PARAM_ACCESS - SNDRV_PCM_HW_PARAM_FIRST_MASK].bits[0] = 1u << SNDRV_PCM_ACCESS_RW_INTERLEAVED;
	memset(&hp.masks[1], 0, sizeof hp.masks[1]);
	hp.masks[SNDRV_PCM_HW_PARAM_FORMAT - SNDRV_PCM_HW_PARAM_FIRST_MASK].bits[0] = 1u << SNDRV_PCM_FORMAT_S16_LE;
	memset(&hp.masks[2], 0, sizeof hp.masks[2]);
	hp.masks[SNDRV_PCM_HW_PARAM_SUBFORMAT - SNDRV_PCM_HW_PARAM_FIRST_MASK].bits[0] = 1u << SNDRV_PCM_SUBFORMAT_STD;
	interval(&hp, SNDRV_PCM_HW_PARAM_SAMPLE_BITS, 16);
	interval(&hp, SNDRV_PCM_HW_PARAM_FRAME_BITS, 32);
	interval(&hp, SNDRV_PCM_HW_PARAM_CHANNELS, 2);
	interval(&hp, SNDRV_PCM_HW_PARAM_RATE, 48000);
	interval(&hp, SNDRV_PCM_HW_PARAM_PERIOD_SIZE, 1024);
	interval(&hp, SNDRV_PCM_HW_PARAM_PERIODS, 2);
	hp.rmask = ~0u;
	if (ioctl(fd, SNDRV_PCM_IOCTL_HW_PARAMS, &hp) < 0) {
		fprintf(stderr, "a13-speechd: %s hw_params: %s\n", path, strerror(errno));
		close(fd);
		return -1;
	}
	struct snd_pcm_sw_params sp;
	memset(&sp, 0, sizeof sp);
	sp.tstamp_mode = SNDRV_PCM_TSTAMP_ENABLE;
	sp.period_step = 1;
	sp.avail_min = 1;
	sp.xfer_align = 512;
	sp.start_threshold = 1024;
	/* never stop: nothing is written; playback starts empty only with
	 * stop_threshold >= the kernel's boundary, huge on a 64-bit task */
	sp.stop_threshold = ~(snd_pcm_uframes_t)0;
	if (ioctl(fd, SNDRV_PCM_IOCTL_SW_PARAMS, &sp) < 0) {
		fprintf(stderr, "a13-speechd: %s sw_params: %s\n", path, strerror(errno));
		close(fd);
		return -1;
	}
	return fd;
}

static int pcm_start(int fd, const char *what)
{
	if (ioctl(fd, SNDRV_PCM_IOCTL_PREPARE) < 0 || ioctl(fd, SNDRV_PCM_IOCTL_START) < 0) {
		fprintf(stderr, "a13-speechd: %s start: %s\n", what, strerror(errno));
		return -1;
	}
	return 0;
}

/* ---- the modem's messages ---- */

/*
 * On ccci_aud every packet starts with the CCCI header (data[0], data[1],
 * channel, reserved). A mailbox message is the header alone: data[0]
 * 0xffffffff, data[1] id << 16 | p16, reserved p32. A payload message:
 * data[1] the packet's length, reserved id << 16 | the payload's length,
 * the payload after the header.
 */
static void mail(unsigned id, unsigned p16, unsigned p32)
{
	uint32_t m[4] = { 0xffffffffu, id << 16 | (p16 & 0xffff), 5, p32 };
	if (write(aud, m, sizeof m) != sizeof m)
		fprintf(stderr, "a13-speechd: message 0x%x: %s\n", id, strerror(errno));
}

static const char *msg_name(unsigned id)
{
	switch (id) {
	case 0xaf00: return "downlink volume done";
	case 0xaf01: return "uplink volume done";
	case 0xaf02: return "uplink mute done";
	case 0xaf03: return "downlink mute done";
	case 0xaf2b: return "device change done";
	case 0xaf20: return "speech on done";
	case 0xaf21: return "speech off done";
	case 0xaf75: return "RAT info";
	case 0xaf90: return "network codec info";
	case 0xafa0: return "MD alive";
	}
	return "?";
}

/* SPH_ON as the HAL sends it: a payload message (sync 0xa2a2, type 0x19,
 * 128 bytes of speech info for a normal call: application 0, BT 0, the
 * AP's rate 3 (48 kHz), open DSP 0, parameters in the share memory (1),
 * valid (1) and their size (0x2de8), index 0, ...) */
static uint8_t sph_on[150] = {
	0x00, 0x00, 0x00, 0x00, 0x86, 0x00, 0x00, 0x00, 0x05, 0x00, 0x00, 0x00, 0x86, 0x00, 0x20, 0x2f,
	0xa2, 0xa2, 0x19, 0x00, 0x80, 0x00, 0x00, 0x00, 0x03, 0x00, 0x01, 0x01, 0xe8, 0x2d, 0x00, 0x00,
	0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
	[106] = 0x01,
};

/* ---- the speech share memory ---- */

/*
 * The speech parameters (gains, filters, echo and noise suppression for
 * each network and band) are not in SPH_ON: the modem reads them from the
 * speech share memory, /dev/ccci_raw_audio (52 KiB), which the HAL lays
 * out as below (as its call log in diag/audio shows it) and fills
 * from the XML of /vendor/etc/audio_param. The modem sends its own data
 * (the network codec info) through the MD-data area. Without the layout
 * the modem has no share memory: on Samsung's kernel the earpiece stayed
 * silent then, and on mainline (run 13) it sent the codec info in the
 * message instead and the call had no voice either way. The parameters
 * are the HAL's, made on this phone (PARAM, see README); without them
 * the modem is told to use its own defaults.
 *   0x00  32 bytes of 0x0a
 *   0x20  AP flag 1, modem flag 0
 *   0x28  per area: offset, size, read index, write index:
 *         sph_param 128 + 12288, ap_data 12416 + 8192, md_data 20608 + 32608
 *   0x78  0x6500, 0x7c (the HAL's version and checksum of the layout)
 *   0x80  the parameters
 */
#define PARAM "/var/lib/a13-speech/sph_param.bin"
#define PARAM_SPEAKER "/var/lib/a13-speech/sph_param-speaker.bin"
#define SHM_LEN 53248
#define MD_DATA_HDR 18		/* word index of md_data's offset */
static volatile uint32_t *shm = MAP_FAILED;
static const uint32_t shm_head[24] = { 1, 0, 128, 12288, 0, 0, 12416, 8192, 0, 0,
	20608, 32608, 0, 0, [22] = 0x6500, [23] = 0x7c };

static int shm_map(void)
{
	int sh = open("/dev/ccci_raw_audio", O_RDWR | O_CLOEXEC);
	if (sh >= 0) {
		shm = mmap(NULL, SHM_LEN, PROT_READ | PROT_WRITE, MAP_SHARED, sh, 0);
		close(sh);
	}
	if (shm == MAP_FAILED) {
		say("no speech share memory");
		return -1;
	}
	return 0;
}

/* the layout there: the guard, the AP flag, the areas' places and sizes
 * and the version (the modem's flag and the indexes are the modem's) */
static int shm_laid_out(void)
{
	for (int i = 0; i < 8; i++)
		if (shm[i] != 0x0a0a0a0a)
			return 0;
	for (int i = 0; i < 24; i++) {
		int place = (i >= 2 && i < 14 && (i - 2) % 4 < 2) || i == 0 || i >= 22;
		if (place && shm[8 + i] != shm_head[i])
			return 0;
	}
	return 1;
}

/* the layout, every index 0 */
static void shm_format(const char *why)
{
	if (shm == MAP_FAILED)
		return;
	for (int i = 0; i < 8; i++)
		shm[i] = 0x0a0a0a0a;
	for (int i = 0; i < 24; i++)
		shm[8 + i] = shm_head[i];
	fprintf(stderr, "a13-speechd: share memory laid out (%s)\n", why);
}

/* the layout if it is not there, then the parameters (the output's own
 * if it has them, else the handset's) */
static int speech_param(int speaker)
{
	static uint8_t prm[12288];
	if (shm == MAP_FAILED)
		return -1;
	if (!shm_laid_out())
		shm_format("it was not");
	int own = speaker;
	int fd = speaker ? open(PARAM_SPEAKER, O_RDONLY | O_CLOEXEC) : -1;
	if (fd < 0) {
		own = 0;
		fd = open(PARAM, O_RDONLY | O_CLOEXEC);
	}
	ssize_t n = fd < 0 ? -1 : read(fd, prm, sizeof prm);
	if (fd >= 0)
		close(fd);
	if (n <= 0) {
		say("no " PARAM ": the modem's default speech parameters");
		return -1;
	}
	for (ssize_t i = 0; i < (n + 3) / 4; i++) {
		uint32_t w = 0;
		memcpy(&w, prm + 4 * i, 4);
		shm[32 + i] = w;
	}
	sph_on[28] = n & 0xff, sph_on[29] = n >> 8;	/* the parameters' size */
	fprintf(stderr, "a13-speechd: speech parameters, %zd bytes%s\n", n,
		own ? " (the loudspeaker's)" : "");
	return 0;
}

/* the printable runs of a message's data, for the log ("codec=AMR;sr=8k;") */
static void text_runs(const uint8_t *p, size_t n, char *out, size_t size)
{
	size_t o = 0, i = 0;
	while (i < n && o + 2 < size) {
		size_t j = i;
		while (j < n && p[j] >= 0x20 && p[j] < 0x7f)
			j++;
		if (j - i >= 4) {
			if (o)
				out[o++] = ' ';
			for (size_t k = i; k < j && o + 1 < size; k++)
				out[o++] = (char)p[k];
		}
		i = j + 1;
	}
	out[o] = 0;
	/* masked as the dump is */
	for (char *s = out; *s; s++) {
		size_t d = strspn(s, "0123456789");
		if (d >= 9)
			memset(s, 'x', d);
		s += d ? d - 1 : 0;
	}
}

/* the network codec info: at p32 in the MD-data area (p16 bytes), or in
 * the message itself; the area's read index follows it */
static unsigned codec_infos;
static void codec_info(const uint8_t *inline_data, size_t inline_len, unsigned p16, unsigned p32)
{
	uint8_t d[512];
	size_t n = 0;
	const char *where = "message";
	if (inline_data) {
		n = inline_len < sizeof d ? inline_len : sizeof d;
		memcpy(d, inline_data, n);
	} else if (shm != MAP_FAILED) {
		uint32_t off = shm[MD_DATA_HDR], size = shm[MD_DATA_HDR + 1];
		where = "share memory";
		if (off + size <= SHM_LEN && size && p16 <= sizeof d) {
			const volatile uint8_t *a = (const volatile uint8_t *)shm + off;
			for (n = 0; n < p16; n++)
				d[n] = a[(p32 + n) % size];
			shm[MD_DATA_HDR + 2] = (p32 + p16) % size;	/* read index */
		}
	}
	if (codec_infos++ < 8) {
		char t[256];
		text_runs(d, n, t, sizeof t);
		fprintf(stderr, "a13-speechd: network codec info (%s, %zu bytes): %s\n", where, n, t);
		if (diag)
			dprint("codec info (%s, %zu bytes): %s\n", where, n, t);
	}
}

/* one packet from the modem; returns its id */
static unsigned others, md_alive;
static unsigned handle(const uint8_t *b, size_t n, int log_all)
{
	uint32_t h[4];
	if (n < 16)
		return 0;
	memcpy(h, b, 16);
	unsigned id, p16, p32;
	int payload = h[0] != 0xffffffffu;
	if (payload) {
		id = h[3] >> 16;
		p16 = h[3] & 0xffff;
		p32 = 0;
	} else {
		id = h[1] >> 16;
		p16 = h[1] & 0xffff;
		p32 = h[3];
	}
	if (id == 0xafa0) {
		/* the modem (re)started: the HAL lays its share memory out
		 * anew, then acknowledges */
		shm_format("MD alive");
		mail(0x2fa0, 0, 0);
		md_alive++;
	} else if (id == 0xaf90) {
		codec_info(payload ? b + 16 : NULL, payload ? n - 16 : 0, p16, p32);
		mail(0x2f90, 0, 0);
	}
	if (log_all || id == 0xafa0 || (id != 0xaf90 && others++ < 24))
		fprintf(stderr, "a13-speechd: from the modem: 0x%04x %s (%s, %u, 0x%x)\n", id,
			msg_name(id), payload ? "payload" : "mailbox", p16, p32);
	return id;
}

/* what came while no call ran (the kernel keeps it), before anything else */
static void drain(void)
{
	uint8_t b[4096];
	struct pollfd p = { aud, POLLIN, 0 };
	for (int i = 0; i < 300 && poll(&p, 1, 20) > 0; i++) {
		ssize_t n = read(aud, b, sizeof b);
		if (n <= 0)
			break;
		handle(b, (size_t)n, 1);
	}
}

/* ---- the diagnostic dump ---- */

static int diag_wanted(void)
{
	const char *e = getenv("A13_SPEECH_DIAG");
	return (e && *e && strcmp(e, "0")) || access("/run/a13-speech.diag", F_OK) == 0;
}

static void dump_dapm_dir(const char *dir)
{
	DIR *d = opendir(dir);
	struct dirent *e;
	unsigned on = 0, all = 0;
	char path[1024], l[256];
	if (!d)
		return;
	dprint("== %s (on, and PCM 2/modem widgets)\n", dir);
	while ((e = readdir(d))) {
		if (e->d_name[0] == '.' || !strcmp(e->d_name, "bias_level"))
			continue;
		snprintf(path, sizeof path, "%s/%s", dir, e->d_name);
		FILE *f = fopen(path, "r");
		if (!f)
			continue;
		if (fgets(l, sizeof l, f)) {
			int is_on = strstr(l, ": On ") != NULL;
			all++;
			on += is_on;
			if (is_on || strstr(e->d_name, "PCM_2") || strstr(e->d_name, "PCM 2") ||
			    strstr(e->d_name, "MD1") || strstr(e->d_name, "Hostless Speech"))
				dput(l);
		}
		fclose(f);
	}
	closedir(d);
	dprint("(%u of %u widgets on)\n", on, all);
}

static void dump(unsigned nr, double since)
{
	char path[512];
	glob_t g;
	struct timespec ts;
	clock_gettime(CLOCK_BOOTTIME, &ts);
	dprint("\n==== dump %u at %.2f s, speech on +%.1f s\n", nr, ts.tv_sec + ts.tv_nsec / 1e9, since);
	for (int s = 0; s < 2; s++) {
		snprintf(path, sizeof path, "/proc/asound/card%d/pcm%d%c/sub0/hw_params", card, dev, s ? 'c' : 'p');
		dfile(path, 0);
		snprintf(path, sizeof path, "/proc/asound/card%d/pcm%d%c/sub0/status", card, dev, s ? 'c' : 'p');
		dfile(path, 0);
	}
	if (glob("/sys/kernel/debug/asoc/*/Hostless_Speech/state", 0, NULL, &g) == 0) {
		for (size_t i = 0; i < g.gl_pathc; i++)
			dfile(g.gl_pathv[i], 0);
		globfree(&g);
	}
	if (glob("/sys/kernel/debug/*audio-controller*/hw_regs", 0, NULL, &g) == 0) {
		for (size_t i = 0; i < g.gl_pathc; i++)
			dfile(g.gl_pathv[i], 0);
		globfree(&g);
	} else {
		dprint("== no AFE hw_regs in debugfs (kernel without it)\n");
	}
	/* after hw_regs: this clears PCM 2's status bits and watches them */
	if (glob("/sys/kernel/debug/*audio-controller*/pcm2_fifo", 0, NULL, &g) == 0) {
		for (size_t i = 0; i < g.gl_pathc; i++)
			dfile(g.gl_pathv[i], 0);
		globfree(&g);
	} else {
		dprint("== no AFE pcm2_fifo in debugfs (kernel without it)\n");
	}
	if (glob("/sys/kernel/debug/asoc/*/*/dapm", GLOB_ONLYDIR, NULL, &g) == 0) {
		for (size_t i = 0; i < g.gl_pathc; i++)
			dump_dapm_dir(g.gl_pathv[i]);
		globfree(&g);
	}
	if (glob("/sys/kernel/debug/asoc/*/dapm", GLOB_ONLYDIR, NULL, &g) == 0) {
		for (size_t i = 0; i < g.gl_pathc; i++)
			dump_dapm_dir(g.gl_pathv[i]);
		globfree(&g);
	}
	static const char *const els[] = {
		"PCM_2_PB_CH1 ADDA_UL_CH1", "PCM_2_PB_CH2 ADDA_UL_CH2",
		"ADDA_DL_CH1 PCM_2_CAP_CH1", "ADDA_DL_CH2 PCM_2_CAP_CH1",
		"I2S1_CH1 PCM_2_CAP_CH1", "I2S1_CH2 PCM_2_CAP_CH1", "I2S1_HD_Mux",
		"DAC In Mux", "Mic Type Mux", "PGA L Mux", "PGA R Mux", "ADC L Mux",
		"ADC R Mux", "PGA Volume", "RCV Mux", "Handset Volume", "Earpiece Switch",
		"Speaker Switch", "Speaker Volume",
	};
	dprint("== mixer\n");
	for (size_t i = 0; i < sizeof els / sizeof *els; i++)
		mixer_show(els[i]);
	dprint("== share memory header (words 0x00-0x7c)\n");
	if (shm == MAP_FAILED) {
		dprint("(not mapped)\n");
	} else {
		for (int i = 0; i < 32; i += 8)
			dprint("%02x: %08x %08x %08x %08x %08x %08x %08x %08x\n", i * 4,
			       shm[i], shm[i + 1], shm[i + 2], shm[i + 3],
			       shm[i + 4], shm[i + 5], shm[i + 6], shm[i + 7]);
	}
	fflush(diag);
}

static void on_signal(int s) { (void)s; stop = 1; }
static volatile sig_atomic_t want_mute = -1;
static void on_mute(int s) { want_mute = s == SIGUSR1; }

/* the paths of the call, set before the PCM opens and cleared after */
static void paths(int speaker, int on)
{
	mixer("PCM_2_PB_CH1 ADDA_UL_CH1", on);
	mixer("PCM_2_PB_CH2 ADDA_UL_CH2", on);
	if (speaker) {
		mixer("I2S1_CH1 PCM_2_CAP_CH1", on);
		mixer("I2S1_CH2 PCM_2_CAP_CH1", on);
	} else {
		mixer("ADDA_DL_CH1 PCM_2_CAP_CH1", on);
		mixer("ADDA_DL_CH2 PCM_2_CAP_CH1", on);
	}
	if (on) {
		mixer_item("DAC In Mux", "Normal Path");
		mixer_item("Mic Type Mux", "ACC");
		mixer_item("PGA L Mux", "AIN0");
		mixer_item("PGA R Mux", "AIN2");
		mixer_item("ADC L Mux", "Left Preamplifier");
		mixer_item("ADC R Mux", "Right Preamplifier");
		mixer("PGA Volume", lv[speaker].pga);	/* the HAL's is 2, 12 dB */
		if (speaker)
			mixer_item("I2S1_HD_Mux", "Low_Jitter");
	} else {
		mixer_item("ADC L Mux", "Idle");
		mixer_item("ADC R Mux", "Idle");
		mixer_item("PGA L Mux", "None");
		mixer_item("PGA R Mux", "None");
		mixer_item("Mic Type Mux", "Idle");
	}
}

static void output(int speaker, int on)
{
	if (speaker) {
		if (on)
			mixer("Speaker Volume", lv[1].volume);	/* -4 dB, as the UCM's */
		mixer("Speaker Switch", on);
	} else {
		mixer("Handset Volume", on ? lv[0].volume : 0);
		mixer_item("RCV Mux", on ? "Voice Playback" : "Open");
		mixer("Earpiece Switch", on);
	}
}

static double now(void)
{
	struct timespec ts;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	return ts.tv_sec + ts.tv_nsec / 1e9;
}

/* both hostless PCMs, opened and started (the paths set before) */
static int pcms_up(void)
{
	char path[64];
	snprintf(path, sizeof path, "/dev/snd/pcmC%dD%dc", card, dev);
	pcm_c = pcm_open(path);
	snprintf(path, sizeof path, "/dev/snd/pcmC%dD%dp", card, dev);
	pcm_p = pcm_c >= 0 ? pcm_open(path) : -1;
	if (pcm_c < 0 || pcm_p < 0)
		return -1;
	if (pcm_start(pcm_p, "playback") < 0 || pcm_start(pcm_c, "capture") < 0)
		return -1;
	return 0;
}

static void pcms_down(void)
{
	if (pcm_c >= 0)
		ioctl(pcm_c, SNDRV_PCM_IOCTL_DROP);
	if (pcm_p >= 0)
		ioctl(pcm_p, SNDRV_PCM_IOCTL_DROP);
	if (pcm_c >= 0)
		close(pcm_c);
	if (pcm_p >= 0)
		close(pcm_p);
	pcm_c = pcm_p = -1;
}

/* the modem's messages for up to SEC seconds, or until ID came */
static int wait_for(unsigned id, double sec)
{
	uint8_t b[4096];
	struct pollfd p = { aud, POLLIN, 0 };
	double end = now() + sec;
	while (now() < end) {
		int ms = (int)((end - now()) * 1000) + 1;
		if (poll(&p, 1, ms) <= 0)
			continue;
		ssize_t n = read(aud, b, sizeof b);
		if (n > 0 && handle(b, (size_t)n, 0) == id)
			return 0;
	}
	return -1;
}

/*
 * The voice to the other output, the modem's speech on all along (see the
 * top). Returns 0 when the new output plays; if its PCMs do not come up,
 * the old output is taken back.
 */
static int route(int *speaker, int to, int muted)
{
	double t0 = now();
	int from = *speaker;
	mail(0x2f03, 0x0001, 0);	/* the downlink muted */
	mail(0x2f02, 0x0001, 0);	/* the uplink muted */
	output(from, 0);
	pcms_down();
	paths(from, 0);
	paths(to, 1);
	int ok = pcms_up() == 0;
	if (!ok) {
		pcms_down();
		usleep(100000);
		ok = pcms_up() == 0;
	}
	if (!ok) {
		fprintf(stderr, "a13-speechd: the %s's PCMs did not start: back to the %s\n",
			to ? "loudspeaker" : "earpiece", from ? "loudspeaker" : "earpiece");
		pcms_down();
		paths(to, 0);
		to = from;
		paths(to, 1);
		if (pcms_up() < 0)
			say("the PCMs did not start again: no voice");
	}
	output(to, 1);
	*speaker = to;
	mail(0x2f01, lv[to].ul, 0);	/* the uplink digital gain of the output */
	int answered = -1;
	if (dev_change) {
		/* the speech mode again: the parameters, then SPH_DEV_CHANGE with
		 * the speech info (SPH_ON's payload under another id) */
		static uint8_t dc[sizeof sph_on];
		int have = speech_param(to) == 0;
		memcpy(dc, sph_on, sizeof dc);
		if (!have)
			dc[27] = dc[28] = dc[29] = 0;
		dc[14] = 0x2b, dc[15] = 0x2f;
		if (write(aud, dc, sizeof dc) != sizeof dc)
			fprintf(stderr, "a13-speechd: SPH_DEV_CHANGE: %s\n", strerror(errno));
		else
			answered = wait_for(0xaf2b, 0.5) == 0;
	}
	mail(0x2f03, 0x0000, 0);	/* the downlink back */
	mail(0x2f02, muted ? 0x0001 : 0x0000, 0);	/* the microphone as the user left it */
	fprintf(stderr, "a13-speechd: voice moved to the %s in %.0f ms, speech on all along%s\n",
		to ? "loudspeaker" : "earpiece", (now() - t0) * 1000,
		answered == 1 ? ", device change answered" : answered == 0 ? ", device change not answered" : "");
	return ok ? 0 : -1;
}

/* a line from a13-ril: "speaker" or "earpiece" */
static char in_buf[64];
static size_t in_len;
static int stdin_read(int *speaker, int muted)
{
	ssize_t n = read(0, in_buf + in_len, sizeof in_buf - 1 - in_len);
	if (n <= 0)
		return -1;	/* a13-ril gone: no more lines */
	in_len += (size_t)n;
	in_buf[in_len] = 0;
	char *nl;
	while ((nl = strchr(in_buf, '\n'))) {
		*nl = 0;
		if (!strcmp(in_buf, "speaker") || !strcmp(in_buf, "earpiece")) {
			int to = in_buf[0] == 's';
			if (to != *speaker)
				route(speaker, to, muted);
		} else if (in_buf[0]) {
			say("an unknown line on stdin");
		}
		size_t rest = in_len - (size_t)(nl + 1 - in_buf);
		memmove(in_buf, nl + 1, rest + 1);
		in_len = rest;
	}
	if (in_len == sizeof in_buf - 1)
		in_len = 0;	/* no line in it: dropped */
	return 0;
}

int main(int argc, char **argv)
{
	int speaker = argc > 1 && !strcmp(argv[1], "speaker");
	int sph = 0;
	char path[64];
	setvbuf(stderr, NULL, _IOLBF, 0);
	if (find_speech_pcm() < 0) {
		say("no Hostless_Speech PCM in /proc/asound/pcm");
		return 1;
	}
	snprintf(path, sizeof path, "/dev/snd/controlC%d", card);
	ctl = open(path, O_RDWR | O_CLOEXEC);
	aud = open("/dev/ccci_aud", O_RDWR | O_CLOEXEC);
	if (ctl < 0 || aud < 0) {
		fprintf(stderr, "a13-speechd: no %s or /dev/ccci_aud\n", path);
		return 1;
	}
	signal(SIGTERM, on_signal);
	signal(SIGINT, on_signal);
	signal(SIGUSR1, on_mute);
	signal(SIGUSR2, on_mute);
	sigset_t us;	/* a13-ril starts us with them blocked: none is lost or fatal */
	sigemptyset(&us);
	sigaddset(&us, SIGUSR1);
	sigaddset(&us, SIGUSR2);
	sigprocmask(SIG_UNBLOCK, &us, NULL);
	int muted = argc > 2 && !strcmp(argv[2], "mute");
	struct stat st;
	int lines = fstat(0, &st) == 0 && S_ISFIFO(st.st_mode);	/* a13-ril's pipe */
	if (diag_wanted()) {
		umask(077);
		diag = fopen("/run/a13-speech-diag.txt", "a");
		if (diag)
			say("diagnostic dumps to /run/a13-speech-diag.txt");
	}
	conf_read();
	mixer_keep();

	shm_map();
	drain();
	int have_param = speech_param(speaker) == 0;

	paths(speaker, 1);
	if (pcms_up() < 0)
		goto off;
	output(speaker, 1);
	if (!have_param)		/* the modem's own defaults */
		sph_on[27] = sph_on[28] = sph_on[29] = 0;
	if (write(aud, sph_on, sizeof sph_on) != sizeof sph_on)
		fprintf(stderr, "a13-speechd: SPH_ON: %s\n", strerror(errno));
	mail(0x2f00, 0x0000, 0);	/* downlink digital volume */
	mail(0x2f01, lv[speaker].ul, 0);	/* uplink digital volume */
	/* the mutes said, not assumed: an earlier run may have left them on */
	mail(0x2f03, 0x0000, 0);
	mail(0x2f02, muted ? 0x0001 : 0x0000, 0);
	fprintf(stderr, "a13-speechd: speech on, %s (hw:%d,%d), parameters %s, share memory %s, "
		"microphone %d dB + %d.%02d dB\n",
		speaker ? "loudspeaker" : "earpiece", card, dev, have_param ? "this phone's" : "the modem's",
		shm == MAP_FAILED ? "none" : "laid out", 6 * lv[speaker].pga, lv[speaker].ul / 4,
		25 * (lv[speaker].ul % 4));

	double t0 = now(), next_dump = t0 + 3;
	unsigned dumps = 0;
	struct pollfd p[2] = { { aud, POLLIN, 0 }, { lines ? 0 : -1, POLLIN, 0 } };
	while (!stop) {
		if (want_mute >= 0) {
			int m = want_mute;
			want_mute = -1;
			if (m != muted) {
				muted = m;
				mail(0x2f02, muted ? 0x0001 : 0x0000, 0);
				fprintf(stderr, "a13-speechd: microphone %s\n", muted ? "muted" : "on");
			}
		}
		if (diag && now() >= next_dump) {
			dump(++dumps, now() - t0);
			next_dump = now() + 20;
		}
		if (poll(p, 2, 500) <= 0)
			continue;
		if (p[1].revents & (POLLIN | POLLHUP | POLLERR)) {
			if (stdin_read(&speaker, muted) < 0)
				p[1].fd = -1;
			continue;	/* a mute that came meanwhile first */
		}
		if (!(p[0].revents & POLLIN))
			continue;
		uint8_t b[4096];
		ssize_t n = read(aud, b, sizeof b);
		if (n > 0)
			handle(b, (size_t)n, 0);
	}
	if (diag)
		dump(++dumps, now() - t0);
	fprintf(stderr, "a13-speechd: %u codec infos, %u MD alive, %u other messages\n",
		codec_infos, md_alive, others);
	mail(0x2f02, 0x0001, 0);	/* the uplink muted */
	output(speaker, 0);
	sph = 1;
off:
	pcms_down();
	paths(speaker, 0);
	if (sph)
		mail(0x2f21, 0, 0);	/* SPH_OFF, as the HAL: after the paths */
	mixer_restore();
	if (diag)
		fclose(diag);
	say("speech off");
	return 0;
}

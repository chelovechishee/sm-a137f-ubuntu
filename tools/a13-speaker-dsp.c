// SPDX-License-Identifier: GPL-2.0-only
/*
 * a13-speaker-dsp: the loudspeaker's loudness, as a LADSPA plugin for
 * PipeWire's filter chain (WirePlumber's node.software-dsp puts it in
 * front of the speaker; see usr/share/wireplumber/wireplumber.conf.d/
 * a13-sound.conf).
 *
 * Samsung's audio HAL makes the A13's small speaker loud with a
 * compressor, not with gain: its music DRC raises quiet sound by up to
 * 12 dB and full-scale sound by 0 dB, and the amplifier itself stays at
 * -3.4 dB. This does the same in one band:
 *   1. a level detector (peak of both channels, 5 ms attack, the
 *      "Release" control) and a static curve: "Gain" dB below
 *      "Threshold", falling linearly in dB to 0 dB at full scale;
 *   2. a look-ahead peak limiter (3 ms) to "Ceiling", so the output
 *      never goes above full scale: the amplifier never sees more than it
 *      did without this plugin. Its gain recovers over 60 ms.
 *   3. a last hard clamp at the ceiling, for rounding only.
 * The audio is delayed by the look-ahead (3 ms).
 *
 * Ports: 0/1 the input (left, right), 2/3 the output, 4 Gain (dB, 0..12),
 * 5 Threshold (dB, -40..-6), 6 Ceiling (dB, -6..0), 7 Release (ms,
 * 20..1000). The LADSPA interface is declared here from its public
 * specification.
 */
#include <math.h>
#include <stdlib.h>
#include <string.h>

/* ---- the LADSPA 1.1 interface ---- */
typedef float LADSPA_Data;
typedef void *LADSPA_Handle;
typedef struct {
	int HintDescriptor;
	LADSPA_Data LowerBound, UpperBound;
} LADSPA_PortRangeHint;
typedef struct LADSPA_Descriptor {
	unsigned long UniqueID;
	const char *Label;
	int Properties;
	const char *Name, *Maker, *Copyright;
	unsigned long PortCount;
	const int *PortDescriptors;
	const char *const *PortNames;
	const LADSPA_PortRangeHint *PortRangeHints;
	void *ImplementationData;
	LADSPA_Handle (*instantiate)(const struct LADSPA_Descriptor *, unsigned long rate);
	void (*connect_port)(LADSPA_Handle, unsigned long port, LADSPA_Data *data);
	void (*activate)(LADSPA_Handle);
	void (*run)(LADSPA_Handle, unsigned long samples);
	void (*run_adding)(LADSPA_Handle, unsigned long samples);
	void (*set_run_adding_gain)(LADSPA_Handle, LADSPA_Data gain);
	void (*deactivate)(LADSPA_Handle);
	void (*cleanup)(LADSPA_Handle);
} LADSPA_Descriptor;
#define PORT_INPUT		0x1
#define PORT_OUTPUT		0x2
#define PORT_CONTROL		0x4
#define PORT_AUDIO		0x8
#define HINT_BOUNDED_BELOW	0x1
#define HINT_BOUNDED_ABOVE	0x2
#define PROP_HARD_RT_CAPABLE	0x4

enum { IN_L, IN_R, OUT_L, OUT_R, GAIN, THRESHOLD, CEILING, RELEASE, PORTS };

#define LOOKAHEAD_S	0.003
#define ATTACK_S	0.005
#define LIMIT_RELEASE_S	0.060

struct dsp {
	LADSPA_Data *port[PORTS];
	float rate;
	unsigned int d;		/* look-ahead in samples */
	unsigned int pos;	/* the ring buffers' write index */
	float *buf_l, *buf_r;	/* the delayed audio, d + 1 */
	float *req;		/* the limiter's needed gain, d + 1 */
	float *held;		/* the held gain, for the moving average, d + 1 */
	double sum;		/* the sum of held[] */
	float env;		/* the compressor's level */
	float rel;		/* the limiter's gain after its release */
	unsigned int since_sum;	/* samples since sum was recomputed */
};

static LADSPA_Handle instantiate(const LADSPA_Descriptor *desc, unsigned long rate)
{
	struct dsp *s = calloc(1, sizeof *s);
	(void)desc;
	if (!s)
		return NULL;
	s->rate = rate;
	s->d = (unsigned int)(LOOKAHEAD_S * rate + 0.5);
	if (s->d < 1)
		s->d = 1;
	s->buf_l = calloc(s->d + 1, sizeof(float));
	s->buf_r = calloc(s->d + 1, sizeof(float));
	s->req = calloc(s->d + 1, sizeof(float));
	s->held = calloc(s->d + 1, sizeof(float));
	if (!s->buf_l || !s->buf_r || !s->req || !s->held) {
		free(s->buf_l), free(s->buf_r), free(s->req), free(s->held), free(s);
		return NULL;
	}
	return s;
}

static void connect_port(LADSPA_Handle h, unsigned long port, LADSPA_Data *data)
{
	struct dsp *s = h;
	if (port < PORTS)
		s->port[port] = data;
}

static void activate(LADSPA_Handle h)
{
	struct dsp *s = h;
	unsigned int n = s->d + 1;
	memset(s->buf_l, 0, n * sizeof(float));
	memset(s->buf_r, 0, n * sizeof(float));
	for (unsigned int i = 0; i < n; i++)
		s->req[i] = s->held[i] = 1.0f;
	s->sum = n;
	s->pos = 0;
	s->env = 0.0f;
	s->rel = 1.0f;
	s->since_sum = 0;
}

static float control(const struct dsp *s, int port, float lo, float hi, float def)
{
	float v = s->port[port] ? *s->port[port] : def;
	if (!(v >= lo))		/* also NaN */
		v = lo;
	return v > hi ? hi : v;
}

static void run(LADSPA_Handle h, unsigned long samples)
{
	struct dsp *s = h;
	const float *in_l = s->port[IN_L], *in_r = s->port[IN_R];
	float *out_l = s->port[OUT_L], *out_r = s->port[OUT_R];
	const float gain_db = control(s, GAIN, 0.0f, 12.0f, 6.0f);
	const float thr_db = control(s, THRESHOLD, -40.0f, -6.0f, -20.0f);
	const float ceil = powf(10.0f, control(s, CEILING, -6.0f, 0.0f, -0.1f) / 20.0f);
	const float rel_s = control(s, RELEASE, 20.0f, 1000.0f, 200.0f) / 1000.0f;
	const float a_att = 1.0f - expf(-1.0f / (ATTACK_S * s->rate));
	const float a_rel = 1.0f - expf(-1.0f / (rel_s * s->rate));
	const float a_lim = 1.0f - expf(-1.0f / (LIMIT_RELEASE_S * s->rate));
	const unsigned int n = s->d + 1;

	if (!in_l || !in_r || !out_l || !out_r)
		return;

	for (unsigned long i = 0; i < samples; i++) {
		float l = in_l[i], r = in_r[i];
		float p = fmaxf(fabsf(l), fabsf(r));

		/* 1. the compressor's level and gain */
		s->env += (p > s->env ? a_att : a_rel) * (p - s->env);
		s->env += 1e-20f;	/* no denormals */
		float lvl = 20.0f * log10f(s->env + 1e-9f);
		float g_db = lvl <= thr_db ? gain_db : lvl >= 0.0f ? 0.0f : gain_db * lvl / thr_db;
		float g = powf(10.0f, g_db / 20.0f);
		l *= g, r *= g;

		/* 2. the limiter: the gain this sample needs, held for the
		 * look-ahead (the minimum of the last d + 1), released slowly,
		 * then averaged over d + 1: at the moment a sample leaves the
		 * delay line, the gain is at most what it needed */
		float pk = fmaxf(fabsf(l), fabsf(r));
		s->req[s->pos] = pk > ceil ? ceil / pk : 1.0f;
		float m = 1.0f;
		for (unsigned int k = 0; k < n; k++)
			m = fminf(m, s->req[k]);
		s->rel += a_lim * (1.0f - s->rel);
		if (m < s->rel)
			s->rel = m;
		s->sum += s->rel - s->held[s->pos];
		s->held[s->pos] = s->rel;
		if (++s->since_sum >= 4096) {	/* no drift in the running sum */
			double t = 0;
			for (unsigned int k = 0; k < n; k++)
				t += s->held[k];
			s->sum = t;
			s->since_sum = 0;
		}
		float lg = (float)(s->sum / n);

		/* the delay line: write now, read the oldest (pos + 1) */
		s->buf_l[s->pos] = l, s->buf_r[s->pos] = r;
		unsigned int old = s->pos + 1 == n ? 0 : s->pos + 1;
		float ol = s->buf_l[old] * lg, or_ = s->buf_r[old] * lg;
		s->pos = old;

		/* 3. rounding only */
		out_l[i] = fminf(fmaxf(ol, -ceil), ceil);
		out_r[i] = fminf(fmaxf(or_, -ceil), ceil);
	}
}

static void cleanup(LADSPA_Handle h)
{
	struct dsp *s = h;
	free(s->buf_l), free(s->buf_r), free(s->req), free(s->held), free(s);
}

static const int port_desc[PORTS] = {
	PORT_INPUT | PORT_AUDIO, PORT_INPUT | PORT_AUDIO,
	PORT_OUTPUT | PORT_AUDIO, PORT_OUTPUT | PORT_AUDIO,
	PORT_INPUT | PORT_CONTROL, PORT_INPUT | PORT_CONTROL,
	PORT_INPUT | PORT_CONTROL, PORT_INPUT | PORT_CONTROL,
};
static const char *const port_names[PORTS] = {
	"In L", "In R", "Out L", "Out R",
	"Gain (dB)", "Threshold (dB)", "Ceiling (dB)", "Release (ms)",
};
/* the same bounds as run() takes; the configuration sets every control */
#define B (HINT_BOUNDED_BELOW | HINT_BOUNDED_ABOVE)
static const LADSPA_PortRangeHint port_hints[PORTS] = {
	{ 0, 0, 0 }, { 0, 0, 0 }, { 0, 0, 0 }, { 0, 0, 0 },
	{ B, 0.0f, 12.0f },
	{ B, -40.0f, -6.0f },
	{ B, -6.0f, 0.0f },
	{ B, 20.0f, 1000.0f },
};

static const LADSPA_Descriptor descriptor = {
	.UniqueID = 0xa13a13,
	.Label = "a13_speaker",
	.Properties = PROP_HARD_RT_CAPABLE,
	.Name = "A13 speaker loudness (compressor + look-ahead limiter)",
	.Maker = "MT6768 port",
	.Copyright = "GPL-2.0-only",
	.PortCount = PORTS,
	.PortDescriptors = port_desc,
	.PortNames = port_names,
	.PortRangeHints = port_hints,
	.instantiate = instantiate,
	.connect_port = connect_port,
	.activate = activate,
	.run = run,
	.cleanup = cleanup,
};

const LADSPA_Descriptor *ladspa_descriptor(unsigned long index)
{
	return index == 0 ? &descriptor : NULL;
}

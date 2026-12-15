// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * a13-gnssd: phase 2 stubs. Everything here waits for spec v2 (the
 * coordinator's full-byte outdoor trace, SPEC 11 Q8, and a second reader
 * pass). Nothing is guessed: no runtime field layout, no command sequence.
 *
 *  - measurement layer (WRITER-BRIEF item 9): DSP runtime messages (SPEC 6)
 *    into per-satellite pseudorange/code phase, Doppler, carrier, C/N0 and
 *    time tags, and navigation words into lnav_decode();
 *  - control layer (item 10): the minimum command set that starts tracking,
 *    acquisition aiding (types 0x01-0x03), clock-offset aiding (0x10, 0x11,
 *    0x15), DSP time set (0x0A);
 *  - sleep (item 11): command 1, and on wake command 2 plus 100 raw zero
 *    bytes (SPEC 9), order open.
 *
 * Clean-room: written from SPEC.md (v1) sections 6, 7 and 9 only.
 */
#include <errno.h>

#include "gnssd.h"
#include "nav.h"

/* Runtime frames arrive here already de-obfuscated per the SPEC 3.3 switch;
 * the link counts them by type and the trace records them. */
void meas_on_runtime_frame(struct nav *nv, const struct frame *f)
{
	(void)nv;
	(void)f;
	/* spec v2: decode f into struct obs[] and LNAV words, then
	 * nav_epoch() at each epoch tick (type 0x28 marks the epoch boundary,
	 * SPEC 6, stamped with CLOCK_BOOTTIME in link_on_frame) */
}

/* SPEC 7, Q4: whether the DSP searches by itself after the boot is open.
 * Phase 1 sends nothing and lets the trace show what the DSP does alone. */
int ctl_start_tracking(struct dev *d, struct nav *nv)
{
	(void)d;
	(void)nv;
	dbg("tracking commands: none yet (spec v2)");
	return 0;
}

int ctl_aiding(struct dev *d, struct nav *nv)
{
	(void)d;
	(void)nv;
	return -ENOSYS;
}

int ctl_clock_aiding(struct dev *d, double drift_mps)
{
	(void)d;
	(void)drift_mps;
	return -ENOSYS;
}

int ctl_time_set(struct dev *d, int week, double tow)
{
	(void)d;
	(void)week;
	(void)tow;
	return -ENOSYS;
}

int ctl_sleep(struct dev *d)
{
	(void)d;
	return -ENOSYS;
}

int ctl_wake(struct dev *d)
{
	(void)d;
	return -ENOSYS;
}

// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * Wait until the kernel's random generator is initialized (getrandom()
 * without GRND_NONBLOCK would no longer block), then tell the kernel log
 * how long after boot that was.
 *
 *   a13-crng            wait, then log "a13: crng ready after N ms"
 *   a13-crng -n         do not wait: exit 0 if ready, 1 if not
 *
 * No libc, like a13-reboot:
 *   aarch64-linux-gnu-gcc -static -nostdlib -Os -s -fno-stack-protector -o a13-crng a13-crng.c
 */
#define SYS_openat 56
#define SYS_write 64
#define SYS_exit 93
#define SYS_nanosleep 101
#define SYS_clock_gettime 113
#define SYS_getrandom 278
#define GRND_NONBLOCK 1
#define CLOCK_BOOTTIME 7
#define AT_FDCWD -100
#define O_WRONLY 1

static long sys(long n, long a, long b, long c, long d)
{
	register long x8 __asm__("x8") = n;
	register long x0 __asm__("x0") = a;
	register long x1 __asm__("x1") = b;
	register long x2 __asm__("x2") = c;
	register long x3 __asm__("x3") = d;
	__asm__ volatile("svc 0" : "+r"(x0) : "r"(x8), "r"(x1), "r"(x2), "r"(x3) : "memory");
	return x0;
}

static int ready(void)
{
	char b[16];
	return sys(SYS_getrandom, (long)b, sizeof b, GRND_NONBLOCK, 0) > 0;
}

void cstart(long *sp)
{
	long argc = sp[0];
	char *a1 = argc > 1 ? (char *)sp[2] : 0;
	long ts[2], pause[2] = { 0, 50000000 };	/* 50 ms */
	char msg[64] = "a13: crng ready after ";
	char num[24];
	int i = 0, n = 22, fd;
	long ms;

	if (a1 && a1[0] == '-' && a1[1] == 'n')
		sys(SYS_exit, ready() ? 0 : 1, 0, 0, 0);
	while (!ready())
		sys(SYS_nanosleep, (long)pause, 0, 0, 0);
	sys(SYS_clock_gettime, CLOCK_BOOTTIME, (long)ts, 0, 0);
	ms = ts[0] * 1000 + ts[1] / 1000000;
	do {
		num[i++] = '0' + ms % 10;
		ms /= 10;
	} while (ms);
	while (i)
		msg[n++] = num[--i];
	msg[n++] = ' ';
	msg[n++] = 'm';
	msg[n++] = 's';
	msg[n++] = '\n';
	fd = sys(SYS_openat, AT_FDCWD, (long)"/dev/kmsg", O_WRONLY, 0);
	sys(SYS_write, fd >= 0 ? fd : 2, (long)msg, n, 0);
	sys(SYS_exit, 0, 0, 0, 0);
}

__asm__(".global _start\n_start:\n\tmov x0, sp\n\tbl cstart\n");

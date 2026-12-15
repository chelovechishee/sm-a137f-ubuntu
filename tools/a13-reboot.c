// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * Restart the phone with an argument for Samsung's bootloader:
 *
 *   a13-reboot download     Download mode (Odin/heimdall)
 *   a13-reboot recovery     the recovery
 *   a13-reboot              a plain restart
 *
 * reboot(2) with LINUX_REBOOT_CMD_RESTART2; Samsung's sec_reboot turns the
 * argument into the boot mode LK reads. No libc, so it is a few hundred
 * bytes and runs in any initramfs:
 *   aarch64-linux-gnu-gcc -static -nostdlib -Os -s -o a13-reboot a13-reboot.c
 */
#define SYS_sync 81
#define SYS_reboot 142
#define SYS_write 64
#define SYS_exit 93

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

static void say(const char *s)
{
	long n = 0;
	while (s[n])
		n++;
	sys(SYS_write, 2, (long)s, n, 0);
}

void cstart(long *sp)
{
	long argc = sp[0];
	char *arg = argc > 1 ? (char *)sp[2] : 0;

	sys(SYS_sync, 0, 0, 0, 0);
	/* LINUX_REBOOT_MAGIC1/2, CMD_RESTART2 or CMD_RESTART */
	if (arg)
		sys(SYS_reboot, 0xfee1dead, 672274793, 0xA1B2C3D4, (long)arg);
	else
		sys(SYS_reboot, 0xfee1dead, 672274793, 0x01234567, 0);
	say("a13-reboot: reboot(2) failed\n");
	sys(SYS_exit, 1, 0, 0, 0);
}

__asm__(".global _start\n_start:\n\tmov x0, sp\n\tbl cstart\n");

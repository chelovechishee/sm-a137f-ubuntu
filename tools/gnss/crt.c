// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * crt.c: the start of a 32-bit Android executable built without the NDK.
 * The kernel leaves argc/argv/envp/auxv at sp; the dynamic linker has
 * already run the executable's constructors, so bionic's __libc_init only
 * needs the raw arguments and main (it calls exit with main's result).
 */
#include "bionic.h"

int main(int, char **, char **);

static const struct structors none;

__attribute__((used, noreturn)) static void start_main(void *raw)
{
	__libc_init(raw, 0, main, &none);
}

__attribute__((naked, noreturn)) void _start(void)
{
	__asm__ volatile("mov r0, sp\n\tb start_main\n");
}

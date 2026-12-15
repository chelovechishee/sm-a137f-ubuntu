/* SPDX-License-Identifier: GPL-2.0-or-later */
/*
 * bionic.h: the few things the GNSS client and shim need from Android's C
 * library (bionic, 32-bit ARM), declared here so they build with plain
 * clang and lld: no NDK, no Android headers. Types follow the 32-bit ABI
 * (long and pointers 4 bytes, time_t 32 bits). The RTLD_ values are
 * bionic's for LP32.
 */
#ifndef A13_GNSS_BIONIC_H
#define A13_GNSS_BIONIC_H

#include <stdarg.h>
#include <stdint.h>
#include <stddef.h>

typedef long ssize_t;
typedef long time_t;
typedef long pthread_t;
typedef int pid_t;
typedef struct { int32_t private_[1]; } pthread_mutex_t;	/* bionic LP32: 4 bytes */

struct timespec { time_t tv_sec; long tv_nsec; };
struct tm { int tm_sec, tm_min, tm_hour, tm_mday, tm_mon, tm_year, tm_wday,
	    tm_yday, tm_isdst; long tm_gmtoff; const char *tm_zone; };

#define CLOCK_REALTIME	0
#define CLOCK_MONOTONIC	1
#define CLOCK_BOOTTIME	7

#define O_RDONLY	0
#define O_WRONLY	1
#define O_RDWR		2
#define O_CREAT		0100
#define O_TRUNC		01000
#define O_APPEND	02000
#define O_NONBLOCK	04000
#define O_CLOEXEC	02000000

#define RTLD_NOW	0
#define RTLD_DEFAULT	((void *)0xffffffff)
#define RTLD_NEXT	((void *)0xfffffffe)

#define SIGINT	2
#define SIGPIPE	13
#define SIGTERM	15
#define SIG_IGN	((void (*)(int))1)

#define EINTR	4
#define EAGAIN	11

#define PTHREAD_MUTEX_INITIALIZER { { 0 } }

int *__errno(void);
#define errno (*__errno())

int open(const char *, int, ...);
int close(int);
ssize_t read(int, void *, size_t);
ssize_t write(int, const void *, size_t);
int fsync(int);
int ioctl(int, int, ...);
int rename(const char *, const char *);
pid_t getpid(void);
int usleep(unsigned);
int clock_gettime(int, struct timespec *);
struct tm *gmtime_r(const time_t *, struct tm *);
void (*signal(int, void (*)(int)))(int);
void exit(int) __attribute__((noreturn));
void _exit(int) __attribute__((noreturn));
char *getenv(const char *);
int atoi(const char *);
long strtol(const char *, char **, int);
size_t strlen(const char *);
int strcmp(const char *, const char *);
int strncmp(const char *, const char *, size_t);
char *strerror(int);
void *memcpy(void *, const void *, size_t);
void *memset(void *, int, size_t);
int snprintf(char *, size_t, const char *, ...);
int vsnprintf(char *, size_t, const char *, va_list);

int pthread_create(pthread_t *, const void *, void *(*)(void *), void *);
int pthread_detach(pthread_t);
int pthread_mutex_lock(pthread_mutex_t *);
int pthread_mutex_unlock(pthread_mutex_t *);

void *dlopen(const char *, int);
void *dlsym(void *, const char *);
char *dlerror(void);

/* the C library's entry for a dynamic executable (crt.c calls it) */
struct structors { void (**preinit)(void); void (**init)(void); void (**fini)(void); };
void __libc_init(void *raw_args, void (*onexit)(void),
		 int (*slingshot)(int, char **, char **),
		 const struct structors *) __attribute__((noreturn));

#endif

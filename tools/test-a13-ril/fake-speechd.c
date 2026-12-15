// SPDX-License-Identifier: GPL-2.0-or-later
/* a stand-in for a13-speechd in the a13-ril test: logs its arguments, USR1/USR2
 * and the lines a13-ril writes on its stdin ("line speaker") */
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static int fd;

static void on_sig(int s)
{
	const char *m = s == SIGUSR1 ? "USR1\n" : "USR2\n";
	if (write(fd, m, strlen(m))) {}
}

int main(int argc, char **argv)
{
	char l[256] = "start";
	fd = open(getenv("SPEECHD_LOG"), O_WRONLY | O_CREAT | O_APPEND, 0600);
	for (int i = 1; i < argc; i++) {
		strncat(l, " ", sizeof l - strlen(l) - 1);
		strncat(l, argv[i], sizeof l - strlen(l) - 1);
	}
	strncat(l, "\n", sizeof l - strlen(l) - 1);
	signal(SIGUSR1, on_sig);
	signal(SIGUSR2, on_sig);
	if (write(fd, l, strlen(l))) {}
	sigset_t us;
	sigemptyset(&us);
	sigaddset(&us, SIGUSR1);
	sigaddset(&us, SIGUSR2);
	sigprocmask(SIG_UNBLOCK, &us, NULL);
	char b[256];
	for (;;) {
		ssize_t n = read(0, b, sizeof b - 1);
		if (n > 0) {
			b[n] = 0;
			for (char *l = strtok(b, "\n"); l; l = strtok(NULL, "\n")) {
				char o[300];
				snprintf(o, sizeof o, "line %s\n", l);
				if (write(fd, o, strlen(o))) {}
			}
		} else if (n == 0 || errno != EINTR) {
			pause();	/* no pipe (or it closed): wait for SIGTERM */
		}
	}
}

/* dropexec: run laserwebd unprivileged from a rooted Android shell.
 *
 * usage: dropexec UID GID PROGRAM [ARG...]
 *
 * Sets the supplementary groups to exactly {GID}, then real/effective/saved
 * GID and UID, then no_new_privs, and execs PROGRAM. A root process that
 * changes all three UIDs away from 0 loses its permitted and effective
 * capabilities; laserwebd's own processsecurity.CheckCurrent then verifies the
 * result before it opens the drive. On Android, give GID 3003 (AID_INET) so
 * the paranoid-network kernel lets the daemon create its listening socket.
 *
 * Freestanding (no libc) so it builds with clang + lld alone:
 *   clang --target=aarch64-linux-gnu -O2 -ffreestanding -fno-builtin \
 *     -fno-stack-protector -fno-pic -nostdlib -static -fuse-ld=lld \
 *     -Wl,-e,_start -o dropexec dropexec.c
 */
static long sys(long n, long a, long b, long c, long d, long e) {
    register long x8 __asm__("x8") = n;
    register long x0 __asm__("x0") = a;
    register long x1 __asm__("x1") = b;
    register long x2 __asm__("x2") = c;
    register long x3 __asm__("x3") = d;
    register long x4 __asm__("x4") = e;
    __asm__ volatile("svc #0" : "+r"(x0) : "r"(x8), "r"(x1), "r"(x2), "r"(x3), "r"(x4) : "memory");
    return x0;
}

enum { SYS_write = 64, SYS_exit = 93, SYS_setresuid = 147, SYS_setresgid = 149,
       SYS_setgroups = 159, SYS_prctl = 167, SYS_execve = 221 };
#define PR_SET_NO_NEW_PRIVS 38

static unsigned long slen(const char *s) { unsigned long n = 0; while (s[n]) n++; return n; }
static void err(const char *s) { sys(SYS_write, 2, (long)s, (long)slen(s), 0, 0); }
static long parse(const char *s) {
    long v = 0;
    if (!*s) return -1;
    for (; *s; s++) {
        if (*s < '0' || *s > '9' || v > 100000000) return -1;
        v = v * 10 + (*s - '0');
    }
    return v;
}

int cmain(long argc, char **argv, char **envp) {
    if (argc < 4) { err("usage: dropexec UID GID PROGRAM [ARG...]\n"); return 2; }
    long uid = parse(argv[1]), gid = parse(argv[2]);
    if (uid <= 0 || gid <= 0) { err("dropexec: UID and GID must be positive\n"); return 2; }
    unsigned int groups[1] = { (unsigned int)gid };
    if (sys(SYS_setgroups, 1, (long)groups, 0, 0, 0) < 0) { err("dropexec: setgroups failed\n"); return 1; }
    if (sys(SYS_setresgid, gid, gid, gid, 0, 0) < 0) { err("dropexec: setresgid failed\n"); return 1; }
    if (sys(SYS_setresuid, uid, uid, uid, 0, 0) < 0) { err("dropexec: setresuid failed\n"); return 1; }
    if (sys(SYS_prctl, PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) < 0) { err("dropexec: no_new_privs failed\n"); return 1; }
    long r = sys(SYS_execve, (long)argv[3], (long)(argv + 3), (long)envp, 0, 0);
    err("dropexec: execve failed\n");
    return r < 0 ? 127 : 1;
}

__attribute__((naked, noreturn)) void _start(void) {
    __asm__ volatile(
        "ldr x0, [sp]\n"
        "add x1, sp, #8\n"
        "add x2, x1, x0, lsl #3\n"
        "add x2, x2, #8\n"
        "bl cmain\n"
        "mov x8, #93\n"
        "svc #0\n");
}

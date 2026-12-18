/* Synthetic fixture only: one synchronization byte, one immutable payload. */
#define _GNU_SOURCE
#include <fcntl.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

int main(void) {
    static const unsigned char fixture[8] = {0, 'a', 's', 'm', 1, 0, 0, 0};
    unsigned char bytes[8];
    char gate;
    struct stat st;
    if (write(STDOUT_FILENO, "READY\n", 6) != 6) return 44;
    if (read(STDIN_FILENO, &gate, 1) != 1 || gate != 'G') return 43;
    int mode = fcntl(3, F_GETFL);
    int seals = fcntl(3, F_GET_SEALS);
    int required = F_SEAL_SEAL | F_SEAL_SHRINK | F_SEAL_GROW | F_SEAL_WRITE;
    if (mode < 0 || (mode & O_ACCMODE) != O_RDONLY || seals < 0 ||
        (seals & required) != required || fstat(3, &st) != 0 ||
        !S_ISREG(st.st_mode) || st.st_size != (off_t)sizeof fixture ||
        pread(3, bytes, sizeof bytes, 0) != (ssize_t)sizeof bytes ||
        memcmp(bytes, fixture, sizeof fixture) != 0) {
        return write(STDOUT_FILENO, "REJECT\n", 7) == 7 ? 42 : 44;
    }
    return write(STDOUT_FILENO, "FD_OK\n", 6) == 6 ? 0 : 44;
}

#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/vm_sockets.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define VSOCK_PORT 5200
#define MAX_CAPTURE (256 * 1024)

static uint64_t now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (uint64_t)ts.tv_sec * 1000ULL + (uint64_t)(ts.tv_nsec / 1000000ULL);
}

static int read_exact(int fd, void *buf, size_t n) {
  uint8_t *p = (uint8_t *)buf;
  size_t got = 0;
  while (got < n) {
    ssize_t r = read(fd, p + got, n - got);
    if (r < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    if (r == 0) return -1;
    got += (size_t)r;
  }
  return 0;
}

static int write_exact(int fd, const void *buf, size_t n) {
  const uint8_t *p = (const uint8_t *)buf;
  size_t sent = 0;
  while (sent < n) {
    ssize_t w = write(fd, p + sent, n - sent);
    if (w < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    sent += (size_t)w;
  }
  return 0;
}

static int read_u32(int fd, uint32_t *out) {
  uint32_t net = 0;
  if (read_exact(fd, &net, 4) < 0) return -1;
  *out = ntohl(net);
  return 0;
}

static int write_u32(int fd, uint32_t val) {
  uint32_t net = htonl(val);
  return write_exact(fd, &net, 4);
}

static char *read_str(int fd, uint32_t *out_len) {
  uint32_t len = 0;
  if (read_u32(fd, &len) < 0) return NULL;
  if (len > 32 * 1024 * 1024) return NULL;
  char *s = (char *)malloc((size_t)len + 1);
  if (!s) return NULL;
  if (len > 0 && read_exact(fd, s, len) < 0) {
    free(s);
    return NULL;
  }
  s[len] = '\0';
  if (out_len) *out_len = len;
  return s;
}

static void mkdir_p(const char *path) {
  char tmp[4096];
  size_t len = strlen(path);
  if (len == 0 || len >= sizeof(tmp)) return;
  memcpy(tmp, path, len + 1);
  for (char *p = tmp + 1; *p; p++) {
    if (*p == '/') {
      *p = '\0';
      mkdir(tmp, 0755);
      *p = '/';
    }
  }
  mkdir(tmp, 0755);
}

static void rm_rf_work(void) {
  pid_t pid = fork();
  if (pid == 0) {
    execl("/bin/rm", "rm", "-rf", "/work/run", (char *)NULL);
    _exit(0);
  }
  if (pid > 0) {
    waitpid(pid, NULL, 0);
  }
}

struct buf_t {
  char *data;
  size_t len;
  size_t cap;
};

static void buf_append(struct buf_t *b, const char *src, size_t n) {
  if (b->len >= MAX_CAPTURE) return;
  if (b->len + n > MAX_CAPTURE) n = MAX_CAPTURE - b->len;
  if (b->len + n > b->cap) {
    size_t ncap = b->cap ? b->cap * 2 : 4096;
    while (ncap < b->len + n) ncap *= 2;
    if (ncap > MAX_CAPTURE) ncap = MAX_CAPTURE;
    char *nd = (char *)realloc(b->data, ncap);
    if (!nd) return;
    b->data = nd;
    b->cap = ncap;
  }
  memcpy(b->data + b->len, src, n);
  b->len += n;
}

static void handle_client(int cfd) {
  uint32_t argc = 0, envc = 0, timeout_ms = 30000, file_count = 0;
  char **argv = NULL;
  char **envv = NULL;

  if (read_u32(cfd, &argc) < 0 || argc == 0 || argc > 1024) return;
  argv = (char **)calloc(argc + 1, sizeof(char *));
  if (!argv) return;
  for (uint32_t i = 0; i < argc; i++) {
    argv[i] = read_str(cfd, NULL);
    if (!argv[i]) goto cleanup;
  }

  if (read_u32(cfd, &envc) < 0 || envc > 1024) goto cleanup;
  envv = (char **)calloc(envc + 1, sizeof(char *));
  if (!envv) goto cleanup;
  for (uint32_t i = 0; i < envc; i++) {
    envv[i] = read_str(cfd, NULL);
    if (!envv[i]) goto cleanup;
  }

  if (read_u32(cfd, &timeout_ms) < 0) goto cleanup;
  if (timeout_ms == 0) timeout_ms = 30000;

  if (read_u32(cfd, &file_count) < 0 || file_count > 100000) goto cleanup;

  rm_rf_work();
  mkdir_p("/work/run");

  for (uint32_t i = 0; i < file_count; i++) {
    uint32_t path_len = 0, data_len = 0;
    char *rel = read_str(cfd, &path_len);
    if (!rel) goto cleanup;
    char *data = read_str(cfd, &data_len);
    if (!data) {
      free(rel);
      goto cleanup;
    }

    if (rel[0] != '/' && strstr(rel, "..") == NULL) {
      char full[4096];
      int n = snprintf(full, sizeof(full), "/work/run/%s", rel);
      if (n > 0 && (size_t)n < sizeof(full)) {
        char *slash = strrchr(full, '/');
        if (slash) {
          *slash = '\0';
          mkdir_p(full);
          *slash = '/';
        }
        int f = open(full, O_WRONLY | O_CREAT | O_TRUNC, 0644);
        if (f >= 0) {
          if (data_len > 0) (void)write_exact(f, data, data_len);
          close(f);
        }
      }
    }
    free(rel);
    free(data);
  }

  int out_pipe[2], err_pipe[2];
  if (pipe(out_pipe) < 0) goto cleanup;
  if (pipe(err_pipe) < 0) {
    close(out_pipe[0]);
    close(out_pipe[1]);
    goto cleanup;
  }

  uint64_t t0 = now_ms();
  pid_t child = fork();
  if (child == 0) {
    close(out_pipe[0]);
    close(err_pipe[0]);
    dup2(out_pipe[1], STDOUT_FILENO);
    dup2(err_pipe[1], STDERR_FILENO);
    close(out_pipe[1]);
    close(err_pipe[1]);

    chdir("/work/run");
    setenv("PATH", "/usr/local/bin:/usr/bin:/bin", 1);
    setenv("HOME", "/tmp", 1);
    setenv("TMPDIR", "/tmp", 1);
    setenv("CI", "1", 1);
    for (uint32_t i = 0; i < envc; i++) {
      putenv(envv[i]);
    }
    execvp(argv[0], argv);
    fprintf(stderr, "execvp(%s) failed: %s\n", argv[0], strerror(errno));
    _exit(127);
  }

  close(out_pipe[1]);
  close(err_pipe[1]);
  fcntl(out_pipe[0], F_SETFL, O_NONBLOCK);
  fcntl(err_pipe[0], F_SETFL, O_NONBLOCK);

  struct buf_t out_buf = {0}, err_buf = {0};
  int out_open = 1, err_open = 1;
  int timed_out = 0;

  while (out_open || err_open) {
    uint64_t elapsed = now_ms() - t0;
    if (elapsed >= timeout_ms) {
      timed_out = 1;
      kill(child, SIGKILL);
      break;
    }
    int wait_ms = (int)(timeout_ms - elapsed);
    if (wait_ms > 200) wait_ms = 200;

    struct pollfd fds[2];
    int nfds = 0;
    if (out_open) {
      fds[nfds].fd = out_pipe[0];
      fds[nfds].events = POLLIN | POLLHUP;
      nfds++;
    }
    if (err_open) {
      fds[nfds].fd = err_pipe[0];
      fds[nfds].events = POLLIN | POLLHUP;
      nfds++;
    }

    int pr = poll(fds, (nfds_t)nfds, wait_ms);
    if (pr < 0 && errno == EINTR) continue;

    char tmp[4096];
    if (out_open) {
      for (;;) {
        ssize_t r = read(out_pipe[0], tmp, sizeof(tmp));
        if (r > 0) {
          buf_append(&out_buf, tmp, (size_t)r);
        } else if (r == 0) {
          out_open = 0;
          break;
        } else {
          if (errno != EAGAIN && errno != EWOULDBLOCK) out_open = 0;
          break;
        }
      }
    }
    if (err_open) {
      for (;;) {
        ssize_t r = read(err_pipe[0], tmp, sizeof(tmp));
        if (r > 0) {
          buf_append(&err_buf, tmp, (size_t)r);
        } else if (r == 0) {
          err_open = 0;
          break;
        } else {
          if (errno != EAGAIN && errno != EWOULDBLOCK) err_open = 0;
          break;
        }
      }
    }
  }

  close(out_pipe[0]);
  close(err_pipe[0]);

  int status = 0;
  waitpid(child, &status, 0);
  uint32_t dur_ms = (uint32_t)(now_ms() - t0);
  int32_t exit_code = timed_out
                          ? 124
                          : (WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status));

  (void)write_u32(cfd, (uint32_t)exit_code);
  (void)write_u32(cfd, dur_ms);
  (void)write_u32(cfd, (uint32_t)out_buf.len);
  if (out_buf.len > 0) (void)write_exact(cfd, out_buf.data, out_buf.len);
  (void)write_u32(cfd, (uint32_t)err_buf.len);
  if (err_buf.len > 0) (void)write_exact(cfd, err_buf.data, err_buf.len);

  free(out_buf.data);
  free(err_buf.data);

cleanup:
  if (argv) {
    for (uint32_t i = 0; i < argc; i++) free(argv[i]);
    free(argv);
  }
  if (envv) {
    for (uint32_t i = 0; i < envc; i++) free(envv[i]);
    free(envv);
  }
  rm_rf_work();
}

int main(void) {
  signal(SIGPIPE, SIG_IGN);

  mkdir("/proc", 0755);
  mkdir("/sys", 0755);
  mkdir("/dev", 0755);
  mkdir("/tmp", 01777);
  mkdir("/work", 0755);

  mount("proc", "/proc", "proc", 0, NULL);
  mount("sysfs", "/sys", "sysfs", 0, NULL);
  mount("devtmpfs", "/dev", "devtmpfs", 0, NULL);
  mount("tmpfs", "/tmp", "tmpfs", 0, "size=256M");
  mount("tmpfs", "/work", "tmpfs", 0, "size=512M");

  setenv("PATH", "/usr/local/bin:/usr/bin:/bin", 1);
  setenv("HOME", "/tmp", 1);
  setenv("TMPDIR", "/tmp", 1);

  int sfd = socket(AF_VSOCK, SOCK_STREAM, 0);
  if (sfd < 0) {
    perror("socket(AF_VSOCK)");
    return 1;
  }

  struct sockaddr_vm addr;
  memset(&addr, 0, sizeof(addr));
  addr.svm_family = AF_VSOCK;
  addr.svm_cid = VMADDR_CID_ANY;
  addr.svm_port = VSOCK_PORT;

  if (bind(sfd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
    perror("bind(AF_VSOCK)");
    return 1;
  }
  if (listen(sfd, 16) < 0) {
    perror("listen(AF_VSOCK)");
    return 1;
  }

  printf("SNAPTEST_GUEST_READY\n");
  fflush(stdout);

  for (;;) {
    int cfd = accept(sfd, NULL, NULL);
    if (cfd < 0) {
      if (errno == EINTR) continue;
      continue;
    }
    handle_client(cfd);
    close(cfd);
  }
  return 0;
}

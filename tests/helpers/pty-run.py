# Run a command in a pseudo-terminal and print what it wrote. When the output contains the text given
# in PTY_ANSWER_AT, send PTY_ANSWER (escape by default) once. Used by tests that need what a person at
# a terminal sees: node has no pty of its own. Python 3 standard library only.
import os, pty, sys, time
answer_at = os.environ.get('PTY_ANSWER_AT', '').encode()
answer = os.environ.get('PTY_ANSWER', '\x1b').encode()
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
out, sent, start = b'', False, time.time()
while time.time() - start < 60:
    try:
        data = os.read(fd, 65536)
    except OSError:
        break
    if not data:
        break
    out += data
    if answer_at and not sent and answer_at in out:
        sent = True
        try:
            time.sleep(0.3)
            os.write(fd, answer)
        except OSError:
            break
try:
    os.waitpid(pid, 0)
except OSError:
    pass
sys.stdout.write(out.decode('utf8', 'replace'))

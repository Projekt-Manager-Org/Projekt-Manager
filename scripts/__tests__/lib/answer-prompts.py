#!/usr/bin/env python3
"""Runs a command on a terminal of its own and answers its prompts, as an
operator would: a script that hides pastes or asks after one cannot be fed
through a pipe.

  answer-prompts.py <answers> <command> [<argument>...]

<answers> has one line per prompt, in order: a text to wait for, a tab, the
answer (`\\n` for a line break, `^D` at the end for Ctrl-D, `^W` alone to close
the terminal's window: exits 129). Prints what the terminal shows, echo
included, and exits as the command does. A prompt that never comes: exits 124.
"""

import os
import pty
import select
import signal
import sys
import time

TIMEOUT_S = 30


def main() -> int:
    with open(sys.argv[1], encoding="utf-8") as f:
        answers = [line.rstrip("\n").split("\t", 1) for line in f]
    pid, fd = pty.fork()
    if pid == 0:
        os.execvp(sys.argv[2], sys.argv[2:])

    unread = b""
    deadline = time.monotonic() + TIMEOUT_S
    while True:
        if not select.select([fd], [], [], max(0, deadline - time.monotonic()))[0]:
            os.kill(pid, signal.SIGKILL)
            print(f"\nanswer-prompts: nothing more for {TIMEOUT_S} s, still to answer: {answers}")
            return 124
        try:
            shown = os.read(fd, 65536)
        except OSError:  # the command ended
            break
        if not shown:
            break
        sys.stdout.buffer.write(shown.replace(b"\r\n", b"\n"))
        sys.stdout.buffer.flush()
        unread += shown
        if answers and answers[0][0].encode() in unread:
            answer = answers.pop(0)[1].replace("\\n", "\n")
            if answer == "^W":
                os.close(fd)
                os.waitpid(pid, 0)
                return 129
            ctrl_d = answer.endswith("^D")
            os.write(fd, answer.removesuffix("^D").encode() + (b"\n\x04" if ctrl_d else b"\n"))
            unread = b""
            deadline = time.monotonic() + TIMEOUT_S
    return os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]) % 256


sys.exit(main())

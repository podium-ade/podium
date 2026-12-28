"""Runs Hindsight only while Podium says memory is on.

The entrypoint of the memory container, in Hindsight's own image, standard library only. Every
POLL seconds it tells the conductor what the engine is doing and is told whether it should be
running. Switching memory on in the web UI starts hindsight-api here; switching it off stops it
and leaves this process, which is about 10 MB, waiting.

It dials the conductor and nothing dials it, and it needs no Docker socket: the engine is a
child process. A conductor that does not answer changes nothing: a running engine keeps
running, and an idle one stays idle until it is told otherwise.

With no conductor to ask it is not a supervisor at all: it becomes hindsight-api, always on.
"""

import json
import os
import re
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from collections import deque

POLL = 2
STOP_GRACE = 30
START_LIMIT = 330
MAX_BACKOFF = 60
EXTRACT = "/memory-llm/v1"
HEALTH = "http://%s:%s/health" % (
    os.environ.get("HINDSIGHT_API_HOST", "127.0.0.1"), os.environ.get("HINDSIGHT_API_PORT", "8888"))
# What the container's health check reads, so being switched off is healthy.
STATE_FILE = os.path.join(tempfile.gettempdir(), "memory-engine")

env = dict(os.environ)
base = env.get("HINDSIGHT_API_LLM_BASE_URL", "").rstrip("/")
# Where the conductor is. The compose files say; a container configured by hand that sends its
# fact extraction to the conductor has said so already.
conductor = env.pop("MEMORY_CONDUCTOR_URL", "").rstrip("/")
token = env.pop("MEMORY_CONDUCTOR_TOKEN", "")
if not conductor and base.endswith(EXTRACT):
    conductor, token = base[: -len(EXTRACT)], env.get("HINDSIGHT_API_LLM_API_KEY", "")
if conductor and token and not env.get("HINDSIGHT_API_LLM_PROVIDER"):
    # No model of its own: extraction goes through the conductor, which puts the key and the
    # model chosen on the Memory page in place of these.
    base = conductor + EXTRACT
    env.update(HINDSIGHT_API_LLM_PROVIDER="openai", HINDSIGHT_API_LLM_MODEL="podium",
               HINDSIGHT_API_LLM_BASE_URL=base, HINDSIGHT_API_LLM_API_KEY=token)
OWN_MODEL = not base.endswith(EXTRACT)
ENGINE = conductor + "/memory-llm/engine"

# An address inside the deployment is never behind a proxy the environment names.
http = urllib.request.build_opener(urllib.request.ProxyHandler({}))

stopping = threading.Event()
signal.signal(signal.SIGTERM, lambda *_: stopping.set())
signal.signal(signal.SIGINT, lambda *_: stopping.set())


def log(msg):
    print("supervisor: " + msg, flush=True)


class Engine:
    def __init__(self):
        self.proc = None
        self.state = "off"
        self.error = ""
        self.tail = deque(maxlen=400)
        self.started = 0.0
        self.failures = 0
        self.retry_at = 0.0

    def start(self):
        self.tail.clear()
        self.started = time.monotonic()
        self.state = "starting"
        self.proc = subprocess.Popen(
            ["hindsight-api"], env=env, start_new_session=True,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace")
        threading.Thread(target=self._copy, args=(self.proc,), daemon=True).start()
        log("started hindsight-api, pid %d" % self.proc.pid)

    def _copy(self, proc):
        for line in proc.stdout:
            sys.stdout.write(line)
            sys.stdout.flush()
            if line.strip():
                self.tail.append(line.strip(" |\r\n"))

    def stop(self):
        if self.proc is None:
            return
        begun = time.monotonic()
        self.proc.terminate()
        try:
            self.proc.wait(STOP_GRACE)
        except subprocess.TimeoutExpired:
            log("did not stop in %ds, killing it" % STOP_GRACE)
        # Whatever it forked goes with it.
        try:
            os.killpg(self.proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        code = self.proc.wait()
        self.proc = None
        log("stopped hindsight-api in %.1fs, exit %s" % (time.monotonic() - begun, code))

    def fail(self, why):
        self.failures += 1
        delay = min(MAX_BACKOFF, 2 ** self.failures)
        self.retry_at = time.monotonic() + delay
        self.state = "failed"
        self.error = why
        log("%s; trying again in %ds" % (why, delay))

    def tick(self, wanted):
        if not wanted:
            self.stop()
            self.state, self.error, self.failures, self.retry_at = "off", "", 0, 0.0
            return
        if self.proc is None:
            if time.monotonic() >= self.retry_at:
                self.start()
            return
        code = self.proc.poll()
        if code is not None:
            self.proc = None
            if code < 0:
                self.fail("the engine was killed (%s); it may have run out of memory"
                          % signal.Signals(-code).name)
                return
            self.fail("the engine exited with code %s: %s" % (code, reason(list(self.tail))))
            return
        if healthy():
            if self.state != "running":
                log("healthy after %.1fs" % (time.monotonic() - self.started))
            self.state, self.error, self.failures = "running", "", 0
        elif self.state != "running" and time.monotonic() - self.started > START_LIMIT:
            self.stop()
            self.fail("the engine was not healthy after %ds" % START_LIMIT)
        elif self.state == "running":
            self.state, self.error = "failed", "the engine is running but its health check fails"


def reason(lines):
    """The line that says why, out of a log that ends with "Application startup failed".

    Python prints a chain of exceptions with the cause first and what it was wrapped in last,
    and the wrapper is a bare RuntimeError, so that is what is passed over.
    """
    raised = [m for m in (re.match(r"([\w.]*(?:Error|Exception)): (.+)", l) for l in lines) if m]
    told = [m for m in raised if m[1] != "RuntimeError"] or raised
    if told:
        why = re.sub(r"^\([\w.]+\) ", "", told[-1][2])
    else:
        why = ([l for l in lines if "ERROR" in l] or lines or ["it printed nothing"])[-1]
    # A connection string in a message carries a password, and this is shown in the web UI.
    return re.sub(r"://[^/@\s]+@", "://", why)[:300]


def healthy():
    try:
        with http.open(HEALTH, timeout=3) as res:
            return res.status == 200
    except OSError:
        return False


def report(engine):
    """Tells the conductor the state; returns whether the engine is wanted, None if unknown."""
    body = json.dumps({"state": engine.state, "error": engine.error, "own_model": OWN_MODEL}).encode()
    req = urllib.request.Request(ENGINE, data=body, method="POST", headers={
        "Authorization": "Bearer " + token, "Content-Type": "application/json"})
    with http.open(req, timeout=5) as res:
        return bool(json.load(res)["enabled"])


def note(state):
    try:
        with open(STATE_FILE, "w") as f:
            f.write(state)
    except OSError as e:
        log("could not write %s: %s" % (STATE_FILE, e))


def main():
    engine = Engine()
    wanted = False
    lost = ""
    log("waiting for the conductor at " + ENGINE)
    while not stopping.is_set():
        try:
            told = report(engine)
            if lost:
                log("the conductor answers again")
                lost = ""
            if told != wanted:
                log("memory is switched " + ("on" if told else "off"))
            wanted = told
        except (OSError, ValueError, KeyError) as e:
            if str(e) != lost:
                lost = str(e)
                log("the conductor does not answer (%s); leaving the engine as it is" % lost)
        engine.tick(wanted)
        note(engine.state)
        stopping.wait(POLL)
    # Said before stopping, so no turn is offered a memory that is about to go.
    engine.state, engine.error = "off", ""
    try:
        report(engine)
    except (OSError, ValueError, KeyError):
        pass
    engine.stop()


if not (conductor and token):
    log("no conductor to ask (MEMORY_CONDUCTOR_URL and MEMORY_CONDUCTOR_TOKEN); the engine is always on")
    note("unmanaged")
    os.execvpe("hindsight-api", ["hindsight-api"], env)
main()

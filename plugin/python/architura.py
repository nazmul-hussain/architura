"""The Python client of Architura: one file, standard library only.

    from architura import Architura, step

    app.add_middleware(Architura, name="shop-api")     # FastAPI, Starlette, any ASGI app

    with step("database", "Save order"):                # also `async with`, also @step(...)
        ...

It never breaks the application: if Architura is not running, nothing is sent. In production
(ENV, APP_ENV or ENVIRONMENT = production) it is off unless ARCHITURA_URL is set.
"""

import asyncio
import atexit
import contextvars
import functools
import json
import os
import queue
import re
import secrets
import threading
import time
import urllib.request

_URL = os.environ.get("ARCHITURA_URL", "http://localhost:4780").rstrip("/")
_PRODUCTION = any(os.environ.get(k, "").lower().startswith("prod") for k in ("ENV", "APP_ENV", "ENVIRONMENT"))
enabled = os.environ.get("ARCHITURA") != "off" and (not _PRODUCTION or "ARCHITURA_URL" in os.environ)
_here: contextvars.ContextVar = contextvars.ContextVar("architura", default=None)
_queue: queue.Queue = queue.Queue(maxsize=5000)
_hold: dict = {}
_asked = 0.0
_worker = None
_lock = threading.Lock()


def _http(path, data=None, timeout=2.0):
    body = None if data is None else json.dumps(data).encode()
    req = urllib.request.Request(_URL + path, body, {"content-type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as res:  # noqa: S310 (own local address)
        return json.load(res)


def _drain():
    batch = []
    while len(batch) < 500:
        try:
            batch.append(_queue.get_nowait())
        except queue.Empty:
            break
    return batch


def _send_all():
    while batch := _drain():
        try:
            _http("/steps", batch)
        except Exception:  # not running: drop
            return False
    return True


def _run():
    while True:
        _queue_ready.wait()
        time.sleep(0.04)
        _queue_ready.clear()
        if not _send_all():
            time.sleep(5)


_queue_ready = threading.Event()


def report(**event):
    global _worker
    if not enabled:
        return
    with _lock:
        if _worker is None:
            _worker = threading.Thread(target=_run, name="architura", daemon=True)
            _worker.start()
            atexit.register(_send_all)
    try:
        _queue.put_nowait({"at": time.time() * 1000, "brake": True, **event})
        _queue_ready.set()
    except queue.Full:
        pass


def _hold_s(block):
    global _hold, _asked
    if time.monotonic() - _asked > 1:
        _asked = time.monotonic()
        try:
            _hold = _http("/api/brake", timeout=0.3).get("holdMs", {})
        except Exception:
            _hold, _asked = {}, _asked + 5
    return min(5000, _hold.get(block, _hold.get("all", 0))) / 1000


def headers():
    """Headers that let the next service continue this request."""
    ctx = _here.get()
    return {"traceparent": f"00-{ctx[0]}-{ctx[1]}-01"} if ctx else {}


class step:
    """One step of the current request, in the block that does the work."""

    def __init__(self, block, name, *, kind="default", detail=""):
        self.block, self.name, self.kind, self.detail = block, name, kind, detail

    def _held(self, seconds, event, sid):
        trace, parent, block = _here.get()
        report(trace=trace, step=sid, parent=parent, block=block, name="Held by the brake", kind="hold",
               detail=f"before {self.block}", event=event, **({"status": "held"} if event == "end" else {}))

    def _start(self):
        up = _here.get()
        self._ids = (up[0] if up else secrets.token_hex(16), secrets.token_hex(8), self.block)
        self._token = _here.set(self._ids)
        report(trace=self._ids[0], step=self._ids[1], parent=up[1] if up else None, block=self.block,
               name=self.name, kind=self.kind, detail=self.detail, event="start")
        return self

    def _end(self, exc):
        _here.reset(self._token)
        more = {}
        if isinstance(exc, (asyncio.CancelledError, GeneratorExit)):
            more = {"status": "cancelled"}
        elif exc is not None:
            more = {"error": (str(exc) or type(exc).__name__)[:160]}
        report(trace=self._ids[0], step=self._ids[1], event="end", **more)

    def __enter__(self):
        if enabled and _here.get() and (s := _hold_s(self.block)) > 0:
            sid = secrets.token_hex(8)
            self._held(s, "start", sid)
            time.sleep(s)
            self._held(s, "end", sid)
        return self._start()

    def __exit__(self, _type, exc, _tb):
        self._end(exc)

    async def __aenter__(self):
        if enabled and _here.get() and (s := await asyncio.to_thread(_hold_s, self.block)) > 0:
            sid = secrets.token_hex(8)
            self._held(s, "start", sid)
            await asyncio.sleep(s)
            self._held(s, "end", sid)
        return self._start()

    async def __aexit__(self, _type, exc, _tb):
        self._end(exc)

    def __call__(self, fn):
        make = functools.partial(step, self.block, self.name, kind=self.kind, detail=self.detail)
        if asyncio.iscoroutinefunction(fn):
            @functools.wraps(fn)
            async def run_async(*args, **kwargs):
                async with make():
                    return await fn(*args, **kwargs)
            return run_async

        @functools.wraps(fn)
        def run(*args, **kwargs):
            with make():
                return fn(*args, **kwargs)
        return run


class Architura:
    """ASGI middleware: every request becomes one trace."""

    def __init__(self, app, name=None):
        self.app = app
        self.name = name or os.environ.get("ARCHITURA_NAME") or os.environ.get("OTEL_SERVICE_NAME") or "app"

    async def __call__(self, scope, receive, send):
        path = scope.get("path", "")
        if not enabled or scope["type"] != "http" or re.search(r"/(health|healthz|livez|readyz|metrics)/?$", path):
            return await self.app(scope, receive, send)
        up = re.match(r"00-([0-9a-f]{32})-([0-9a-f]{16})-", dict(scope["headers"]).get(b"traceparent", b"").decode("latin-1"))
        ids = (up[1] if up else secrets.token_hex(16), secrets.token_hex(8), self.name)
        shape = "/".join(":id" if re.fullmatch(r"\d+|[0-9a-f-]{16,}", p, re.I) else p for p in path.split("/")) or "/"
        report(trace=ids[0], step=ids[1], parent=up[2] if up else None, block=self.name, kind="server", name=f"{scope['method']} {shape}", event="start")
        code = 500

        async def watch(message):
            nonlocal code
            if message["type"] == "http.response.start":
                code = message["status"]
            await send(message)

        token = _here.set(ids)
        try:
            await self.app(scope, receive, watch)
        finally:
            _here.reset(token)
            report(trace=ids[0], step=ids[1], event="end", **({"error": f"HTTP {code}"} if code >= 400 else {"detail": f"HTTP {code}"}))

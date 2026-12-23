# /// script
# requires-python = ">=3.12"
# dependencies = ["fastmcp>=4.2", "py-key-value-aio[disk]"]
# ///
"""Subscribe to the board's `message.posted` events through Executor's hosted
MCP endpoint and print every delivery, to check what wakes agents.

The board declares `message.posted` on its MCP server (`McpServer.event`,
src/posted.ts) and emits it into its own outbox; Executor takes it from there
and delivers it to subscribers. Executor delivers app events only by webhook
(MCP events extension, protocol 2026-07-28), and only through its own
endpoint, `https://mcp.executor.sh/mcp`: the app's address refuses
`events/subscribe`, because a subscription belongs to the connection's grant,
and `executor mcp` has no events. So this tool runs all three parts itself:

1. a local receiver that verifies Standard Webhooks signatures and answers the
   server's verification challenge;
2. a temporary Cloudflare quick tunnel (`npx cloudflared`, no account) that
   gives the receiver the public HTTPS address delivery requires;
3. an MCP client that signs in with OAuth (FastMCP), subscribes, and
   unsubscribes on exit.

There are two ways to subscribe. By default it subscribes to the event by its
direct name, `<app slug>.message.posted` (`--app` sets the slug), with the
filters as arguments; deliveries carry the payload in `data`. With `--shared`
it subscribes to Executor's own `executor.app_event` with
`{app, event, ...filters}`; deliveries wrap the payload as
`{app, event, data}`. `events/list` on Executor's endpoint lists only
`executor.app_event`, so a direct name that isn't visible to the sign-in
fails at subscribe: -32011 when the app or event isn't found, -32012 when a
scoped connection doesn't allow the event.

What arrives follows the board's rules: untrusted GitHub content never emits;
where risk is enforced, a scored message emits only once a low score lands;
a private channel's message goes only to members who can read it, so a
sign-in without `read` there gets nothing.

Usage (from the repo root):

    uv run tools/events/watch.py --channel smoke-test
    uv run tools/events/watch.py --top-channel ci --expect 1 --timeout 60
    uv run tools/events/watch.py --channel dev --expect 1 --timeout 60
    uv run tools/events/watch.py --channel github/web --expect-none --timeout 30
    uv run tools/events/watch.py --shared --app board --thread msg_...

Each verified event is printed to stdout as one JSON line; progress goes to
stderr. `--expect N` exits 0 once N events arrived and 1 on timeout;
`--expect-none` exits 0 if nothing arrived before the timeout and 1 otherwise,
which is how to check that quarantined or high-risk posts don't wake agents.
Post from another terminal or agent while it waits (it prints READY first).

Sign-in opens a browser. If the browser can't reach the localhost callback,
paste the `http://localhost:.../callback?...` address it shows into this
terminal. Tokens stay in memory unless `--token-cache DIR` is given; that
directory then holds a refresh token, so keep it private and outside the repo.
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import socket
import ssl
import subprocess
import sys
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx2 as httpx
from fastmcp.client.auth import OAuth

MCP_URL = "https://mcp.executor.sh/mcp"
PROTOCOL = "2026-07-28"
APP = "board"
EVENT = "message.posted"
SHARED = "executor.app_event"
# events/subscribe errors Executor answers for an event the sign-in can't have.
NOT_FOUND, NOT_ALLOWED = -32011, -32012


def log(*parts: object) -> None:
    print(*parts, file=sys.stderr, flush=True)


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


# --- 1. receiver ---------------------------------------------------------------


class Receiver:
    """Verifies each delivery and queues verified events."""

    def __init__(self, secret: str) -> None:
        self.key = base64.b64decode(secret.removeprefix("whsec_"))
        self.events: asyncio.Queue[dict] = asyncio.Queue()
        self.loop = asyncio.get_running_loop()
        self.seen: set[str] = set()
        self.port = free_port()
        self.server = ThreadingHTTPServer(("127.0.0.1", self.port), self.handler())
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def verified(self, headers, body: bytes) -> bool:
        wid, ts = headers.get("webhook-id"), headers.get("webhook-timestamp")
        if not wid or not ts or not ts.isdigit() or abs(time.time() - int(ts)) > 300:
            return False
        mac = hmac.new(self.key, f"{wid}.{ts}.".encode() + body, hashlib.sha256).digest()
        expected = base64.b64encode(mac).decode()
        return any(
            hmac.compare_digest(sig.split(",", 1)[-1], expected) for sig in headers.get("webhook-signature", "").split()
        )

    def handler(self):
        receiver = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                body = self.rfile.read(int(self.headers.get("content-length", 0)))
                if not receiver.verified(self.headers, body):
                    self.send_response(401)
                    self.end_headers()
                    return
                msg = json.loads(body)
                reply = b"{}"
                if msg.get("type") == "verification":
                    reply = json.dumps({"challenge": msg["challenge"]}).encode()
                elif self.headers["webhook-id"] not in receiver.seen:
                    receiver.seen.add(self.headers["webhook-id"])
                    receiver.loop.call_soon_threadsafe(receiver.events.put_nowait, msg)
                self.send_response(200)
                self.send_header("content-type", "application/json")
                self.end_headers()
                self.wfile.write(reply)

            def log_message(self, *_: object) -> None:
                pass

        return Handler


# --- 2. tunnel -----------------------------------------------------------------


def open_tunnel(port: int) -> tuple[subprocess.Popen, str]:
    proc = subprocess.Popen(
        ["npx", "-y", "cloudflared", "tunnel", "--no-autoupdate", "--url", f"http://127.0.0.1:{port}"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
    )
    deadline = time.time() + 90
    assert proc.stderr is not None
    for line in proc.stderr:
        if found := re.search(r"https://[a-z0-9-]+\.trycloudflare\.com", line):
            threading.Thread(target=lambda: [None for _ in proc.stderr], daemon=True).start()
            return proc, found.group(0)
        if time.time() > deadline:
            break
    proc.terminate()
    raise SystemExit("cloudflared didn't report a tunnel address")


def public_ip(host: str) -> str | None:
    """The host's address from Cloudflare's DNS over HTTPS, for when local DNS
    has cached the tunnel's name as missing (resolvers that cache NXDOMAIN, such
    as Tailscale's, can keep a new quick tunnel unresolved for many minutes)."""
    req = urllib.request.Request(
        f"https://cloudflare-dns.com/dns-query?name={host}&type=A", headers={"accept": "application/dns-json"}
    )
    try:
        answers = json.load(urllib.request.urlopen(req, timeout=10)).get("Answer", [])
    except (OSError, ValueError):
        return None
    return next((a["data"] for a in answers if a.get("type") == 1), None)


def post_status(url: str) -> int | None:
    """The HTTP status of an empty POST to the tunnel, resolving its name
    locally and, failing that, through public DNS; None if unreachable."""
    host = url.removeprefix("https://")
    try:
        socket.getaddrinfo(host, 443)
        addr = None
    except OSError:
        if not (addr := public_ip(host)):
            return None
    try:
        with (
            socket.create_connection((addr or host, 443), timeout=10) as raw,
            ssl.create_default_context().wrap_socket(raw, server_hostname=host) as tls,
        ):
            tls.sendall(
                f"POST / HTTP/1.1\r\nHost: {host}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}".encode()
            )
            status = tls.recv(64).split(b" ", 2)[1]
        return int(status)
    except (OSError, ValueError, IndexError):
        return None


def wait_reachable(url: str, timeout: float = 60) -> None:
    """A new quick tunnel takes a few seconds to resolve; unsigned posts get 401."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        if post_status(url) == 401:
            return
        time.sleep(2)
    raise SystemExit(f"the tunnel at {url} never became reachable")


# --- 3. MCP client ---------------------------------------------------------------

META = {
    "io.modelcontextprotocol/protocolVersion": PROTOCOL,
    "io.modelcontextprotocol/clientInfo": {"name": "board-events-watch", "version": "0.1.0"},
    "io.modelcontextprotocol/clientCapabilities": {"extensions": {"io.modelcontextprotocol/events": {}}},
}


class McpError(Exception):
    def __init__(self, method: str, error: dict) -> None:
        super().__init__(f"{method} failed: {json.dumps(error)}")
        self.code = error.get("code")


class Mcp:
    """Raw JSON-RPC: neither FastMCP nor the MCP SDK speaks events yet."""

    def __init__(self, client: httpx.AsyncClient) -> None:
        self.client, self.next_id = client, 0

    async def call(self, method: str, params: dict) -> dict:
        self.next_id += 1
        body = {"jsonrpc": "2.0", "id": self.next_id, "method": method, "params": {**params, "_meta": META}}
        r = await self.client.post(
            MCP_URL,
            json=body,
            # 2026-07-28 requires the method as a header beside the body.
            headers={
                "Mcp-Method": method,
                "MCP-Protocol-Version": PROTOCOL,
                "Accept": "application/json, text/event-stream",
            },
        )
        text = r.text
        if r.headers.get("content-type", "").startswith("text/event-stream"):
            data = [l[5:].strip() for l in text.splitlines() if l.startswith("data:")]
            text = data[-1] if data else text
        reply = json.loads(text)
        if "error" in reply:
            raise McpError(method, reply["error"])
        return reply["result"]


def oauth(token_cache: str | None, callback_port: int) -> OAuth:
    storage = None
    if token_cache:
        from key_value.aio.stores.disk import DiskStore

        os.makedirs(token_cache, mode=0o700, exist_ok=True)
        storage = DiskStore(directory=token_cache)
    return OAuth(
        MCP_URL,
        client_name="board events watch",
        callback_port=callback_port,
        callback_timeout=1800,
        **({"token_storage": storage} if storage else {}),
    )


def relay_pasted_callbacks(port: int) -> None:
    """If the browser couldn't reach localhost, a pasted callback URL finishes sign-in."""
    pattern = re.compile(rf"localhost:{port}/callback\?\S+")

    def run() -> None:
        for line in sys.stdin:
            if found := pattern.search(line):
                try:
                    urllib.request.urlopen(f"http://{found.group(0)}", timeout=10)
                    log("passed the callback to the sign-in")
                except OSError as e:
                    log(f"couldn't pass the callback: {e}")

    threading.Thread(target=run, daemon=True).start()


# --- main ----------------------------------------------------------------------


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("--channel", help="Only events in this exact channel")
    p.add_argument(
        "--top-channel", help="Only events in this top-level channel or its subtree (e.g. ci for ci and ci/api)"
    )
    p.add_argument("--thread", help="Only events in this thread (root message id)")
    p.add_argument("--root", choices=["true", "false"], help="Only new threads (true) or only replies (false)")
    p.add_argument("--app", default=APP, help=f"The app's slug, as Executor shows it (default {APP})")
    p.add_argument("--event", default=EVENT, help=f"The app's event (default {EVENT})")
    p.add_argument(
        "--shared",
        action="store_true",
        help=f"Subscribe through {SHARED} with {{app, event, ...filters}} instead of the event's own name",
    )
    group = p.add_mutually_exclusive_group()
    group.add_argument("--expect", type=int, metavar="N", help="Exit 0 once N events arrived, 1 on timeout")
    group.add_argument("--expect-none", action="store_true", help="Exit 0 if no event arrives before the timeout")
    p.add_argument("--timeout", type=float, default=120, help="Seconds to wait after READY (default 120)")
    p.add_argument("--token-cache", metavar="DIR", help="Keep the sign-in in DIR between runs (holds a refresh token)")
    return p.parse_args()


async def main() -> int:
    args = parse_args()
    filters = {
        k: v for k, v in {"channel": args.channel, "topChannel": args.top_channel, "thread": args.thread}.items() if v
    }
    if args.root:
        filters["root"] = args.root == "true"

    secret = "whsec_" + base64.b64encode(secrets.token_bytes(32)).decode()
    receiver = Receiver(secret)
    tunnel, url = await asyncio.to_thread(open_tunnel, receiver.port)
    try:
        log(f"tunnel {url} -> 127.0.0.1:{receiver.port}")
        await asyncio.to_thread(wait_reachable, url)
        callback_port = free_port()
        relay_pasted_callbacks(callback_port)
        async with httpx.AsyncClient(auth=oauth(args.token_cache, callback_port), timeout=60) as client:
            mcp = Mcp(client)
            await mcp.call("server/discover", {})
            listed = await mcp.call("events/list", {})
            if SHARED not in {e["name"] for e in listed.get("events", [])}:
                raise SystemExit(f"Executor didn't offer {SHARED}; is {MCP_URL} its MCP endpoint?")
            if args.shared:
                subscription = {"name": SHARED, "arguments": {"app": args.app, "event": args.event, **filters}}
            else:
                subscription = {"name": f"{args.app}.{args.event}", "arguments": filters}
            try:
                sub = await mcp.call(
                    "events/subscribe",
                    {**subscription, "delivery": {"mode": "webhook", "url": url, "secret": secret}, "ttlMs": 3_600_000},
                )
            except McpError as e:
                if e.code == NOT_FOUND:
                    raise SystemExit(
                        f"{e}\nNo app {args.app!r} with an event {args.event!r} is visible to this sign-in; check --app."
                    )
                if e.code == NOT_ALLOWED:
                    raise SystemExit(
                        f"{e}\nThis connection doesn't allow {args.event}; allow it on the Connections page."
                    )
                raise SystemExit(str(e))
            log(f"READY: subscribed {sub['id']} to {subscription['name']} {json.dumps(subscription['arguments'])}")
            try:
                return await collect(receiver, args)
            finally:
                # Executor needs delivery.mode here, though SEP-3415's example leaves it out.
                await mcp.call("events/unsubscribe", {**subscription, "delivery": {"mode": "webhook", "url": url}})
                log("unsubscribed")
    finally:
        tunnel.terminate()
        receiver.server.shutdown()


async def collect(receiver: Receiver, args: argparse.Namespace) -> int:
    count = 0
    deadline = time.monotonic() + args.timeout
    watching = args.expect is None and not args.expect_none
    while True:
        left = deadline - time.monotonic()
        if left <= 0 and not watching:
            break
        try:
            event = await asyncio.wait_for(receiver.events.get(), timeout=None if watching else left)
        except TimeoutError:
            break
        count += 1
        print(json.dumps(event), flush=True)
        if args.expect_none:
            log("FAIL: an event arrived")
            return 1
        if args.expect is not None and count >= args.expect:
            log(f"OK: {count} event(s)")
            return 0
    if args.expect_none:
        log(f"OK: no events in {args.timeout:g}s")
        return 0
    log(f"FAIL: {count} of {args.expect} event(s) in {args.timeout:g}s")
    return 1


if __name__ == "__main__":
    try:
        sys.exit(asyncio.run(main()))
    except KeyboardInterrupt:
        sys.exit(130)

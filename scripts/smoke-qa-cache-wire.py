"""Real OMP Chat Completions cache-prefix & isolated-JSONL smoke test against a loopback-only fake model.

Run from the repository root with no external network:
  unshare -Urn bash -c 'ip link set lo up; exec python3 "$@"' wire \
    scripts/smoke-qa-cache-wire.py "$PWD" "$(command -v omp)"
"""
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

repo = sys.argv[1]
omp_args = sys.argv[2:]
cache_key_enabled = os.environ.get("LITE2_FIXTURE_CACHE_KEY", "0") == "1"
frames = []


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_POST(self):
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        messages = payload.get("messages", [])
        serialized = json.dumps(messages)
        tools = payload.get("tools", [])
        names = [x.get("function", {}).get("name") for x in tools]
        is_child = "QA-WITNESS-FORK" in serialized and "You are QA" in serialized
        action = None
        for entry in reversed(messages):
            if entry.get("role") == "tool":
                action = entry.get("content", "")
                break
        seq = len(frames)
        frames.append((is_child, payload, action))
        call = None
        if is_child:
            call = ("break", {"report": "offline report done"})
        elif "todo" in names and "read" in names:
            if not action:
                call = ("todo", {"mode": "sync", "role": "steward", "task": "Read a real file before dispatch."})
            elif "Entered sync Steward investigation" in action:
                call = ("read", {"path": "AGENTS.md"})
            elif "Ticket Station Method" in action:
                call = ("break", {})
            elif "Scope exited" in action:
                call = ("todo", {"mode": "async", "role": "qa", "name": "cache", "task": "QA-WITNESS-FORK"})

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Connection", "close")
        self.end_headers()

        def event(delta, fin=None, usage=None):
            chunk = {
                "id": f"chatcmpl-fixture-{seq}",
                "object": "chat.completion.chunk",
                "created": int(time.time()),
                "model": "herd-wire-fixture",
                "choices": [{"index": 0, "delta": delta, "finish_reason": fin}] if not usage else [],
                **({"usage": usage} if usage else {}),
            }
            self.wfile.write(("data: " + json.dumps(chunk) + "\n\n").encode())

        event({"role": "assistant"})
        if call:
            event(
                {
                    "tool_calls": [
                        {
                            "index": 0,
                            "id": f"call_fixture_{seq}",
                            "type": "function",
                            "function": {"name": call[0], "arguments": json.dumps(call[1])},
                        }
                    ]
                },
                "tool_calls",
            )
        else:
            event({"content": "Offline complete."}, "stop")
        event(
            {},
            usage={
                "prompt_tokens": 200,
                "completion_tokens": 20,
                "total_tokens": 220,
                "prompt_tokens_details": {"cached_tokens": 0},
            },
        )
        self.wfile.write(b"data: [DONE]\n\n")


srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
threading.Thread(target=srv.serve_forever, daemon=True).start()

with tempfile.TemporaryDirectory() as home:
    Path(home, "models.yml").write_text(
        json.dumps(
            {
                "providers": {
                    "kw92": {
                        "baseUrl": f"http://127.0.0.1:{srv.server_port}/v1",
                        "api": "openai-completions",
                        "auth": "none",
                        "models": [
                            {
                                "id": "herd-wire-fixture",
                                "name": "Fixture",
                                "reasoning": True,
                                "input": ["text"],
                                "contextWindow": 100000,
                                "maxTokens": 4096,
                                "compat": {"supportsPromptCacheKey": cache_key_enabled},
                            }
                        ],
                    }
                }
            }
        )
    )
    env = dict(HOME=home, PATH="/usr/bin:/bin", TERM="xterm-256color", PI_CODING_AGENT_DIR=home)
    cmd = [
        *omp_args,
        "--offline",
        "--mode",
        "rpc",
        "--provider",
        "kw92",
        "--model",
        "herd-wire-fixture",
        "--thinking",
        "medium",
        "--session-dir",
        f"{home}/sessions",
        "--no-extensions",
        "--no-skills",
        "--approval-mode",
        "yolo",
        "--extension",
        f"{repo}/src/host/main.mjs",
    ]
    with open(f"{home}/err", "w+") as err, open(f"{home}/events", "w+") as out:
        proc = subprocess.Popen(
            cmd,
            cwd=repo,
            env=env,
            stdin=subprocess.PIPE,
            stdout=out,
            stderr=err,
            text=True,
        )
        time.sleep(1)
        proc.stdin.write('{"id":"run","type":"prompt","message":"Exercise QA prefix parity offline."}\n')
        proc.stdin.flush()
        for _ in range(90):
            if any(x[0] for x in frames) or proc.poll() is not None:
                break
            time.sleep(0.1)
        # Allow QA break and sub-session dispose to flush to disk.
        time.sleep(0.6)
        proc.terminate()
        proc.wait(timeout=5)
        if not any(x[0] for x in frames):
            out.seek(0)
            for line in out:
                if "errorMessage" in line or "tool_execution_end" in line:
                    q = json.loads(line)
                    print(q.get("message", {}).get("errorMessage") or (q.get("toolName"), q.get("isError")))
            err.seek(0)
            print(err.read()[-1500:])
            raise SystemExit("no QA request")

    # Verify independent child JSONL exists on disk and holds ZERO copied parent history.
    sessions_root = Path(home, "sessions")
    all_jsonls = sorted(sessions_root.rglob("*.jsonl"))
    sub_jsonls = [p for p in all_jsonls if p.parent != sessions_root]
    assert len(sub_jsonls) == 1, f"Expected 1 isolated QA sub-session JSONL, got {all_jsonls}"
    sub_disk_text = sub_jsonls[0].read_text(errors="replace")
    assert "Exercise QA prefix parity offline." not in sub_disk_text, "Parent prompt was copied into child JSONL!"
    assert "Ticket Station Method" not in sub_disk_text, "Parent read output was copied into child JSONL!"

child_idx = next(i for i, f in enumerate(frames) if f[0])
p = next(f[1] for f in reversed(frames[:child_idx]) if not f[0] and "Scope exited" in str(f[2]))
q = frames[child_idx][1]
pt = {x["function"]["name"]: x for x in p["tools"]}
qt = {x["function"]["name"]: x for x in q["tools"]}
print(
    "changed tools",
    sorted(set(pt) ^ set(qt)),
    [(n, pt[n]["function"].get("parameters") == qt[n]["function"].get("parameters")) for n in pt.keys() & qt.keys() if pt[n] != qt[n]],
)
print(
    "messages",
    len(p["messages"]),
    len(q["messages"]),
    next((i for i, (a, b) in enumerate(zip(p["messages"], q["messages"])) if a != b), None),
)
assert q["messages"][: len(p["messages"])] == p["messages"], "conversation prefix differs"
assert p["tools"] == q["tools"], "tool definitions differ"
assert bool(p.get("prompt_cache_key")) == cache_key_enabled, "unexpected owner cache route support"
assert q.get("prompt_cache_key") == p.get("prompt_cache_key"), "QA did not inherit the owner cache route"
assert {k: v for k, v in p.items() if k not in ("messages", "tools")} == {
    k: v for k, v in q.items() if k not in ("messages", "tools")
}, "request configuration differs"
print(f"PASS: identical serialized dispatch prefix, tools, and zero-copy isolated child JSONL (cache_key={int(cache_key_enabled)})")

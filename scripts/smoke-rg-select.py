#!/usr/bin/env python3
"""Exercise the actual OMP tool entry point with a loopback-only fake model."""
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from tempfile import TemporaryDirectory

repo = Path(__file__).resolve().parents[1]
finished = threading.Event()
frames = []
bash_smoke = os.environ.get("HERD_SMOKE_BASH") == "1"

def search(intent, pattern, accept, body="block"):
    return {"intent": intent, "rg": {"pattern": pattern, "path": "demo.py"},
            "sql": "SELECT * FROM evidence ORDER BY start_line LIMIT 2", "accept": accept, "body": body}

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        messages = payload.get("messages", [])
        all_text = json.dumps(messages)
        tools = [t.get("function", {}).get("name") for t in payload.get("tools", [])]
        action = next((str(x["content"]) for x in reversed(messages) if x.get("role") == "tool"), "")
        child = "You are Scout." in all_text
        auxiliary = any(x in all_text for x in ("<title-request>", "<composer-prediction>"))
        call = None
        prose = "Offline complete."
        if not auxiliary and "rg_select" in tools:
            frames.append((child, action, tools, "PRIVATE_PARENT_SMOKE_MARKER" in all_text))
            if bash_smoke:
                if child:
                    call = ("break", {"report": "SCOUT-LOG-REPORT", "exec": {
                        "tool": "bash_select", "args": {"sql": "SELECT * FROM lines WHERE text = 'needle'", "intent": "Return the exact needle line.", "accept": "EXISTS (SELECT 1 FROM result)"}}})
                    prose = "SCOUT-LOG-PROSE"
                elif "SCOUT-LOG-PROSE" in action and "2: needle" in action:
                    call = ("bash_select", {"command": "sleep 2; printf y >> executions", "intent": "Verify the native job receipt; it is the only evidence needed.", "accept": "1"})
                elif "background" in action.lower():
                    finished.set()
                elif not action:
                    call = ("bash_select", {"command": "printf 'normal\nneedle\n'; printf x >> executions",
                                            "sql": "SELECT * FROM lines LIMIT 0", "accept": "0",
                                            "intent": "Find the needle from the original output."})
            elif child:
                background = "SCOUT-ASYNC-INTENT" in all_text
                if background:
                    time.sleep(0.25)
                tag = "ASYNC" if background else "SYNC"
                call = ("break", {"report": f"SCOUT-{tag}-REPORT",
                                   "exec": {"tool": "rg_select", "args": search("Return term body", "needle", "EXISTS (SELECT 1 FROM result)")}})
                prose = f"SCOUT-{tag}-PROSE"
            elif any("SCOUT-ASYNC-REPORT" in str(m.get("content")) for m in messages):
                if "SCOUT-ASYNC-PROSE" in all_text and "return 'needle'" in all_text:
                    finished.set()
            elif "Investigation started:" in action:
                prose = "Waiting for asynchronous Scout."
            elif "SCOUT-SYNC-REPORT" in action:
                if "SCOUT-SYNC-PROSE" in action and '@ "demo.py" 1..3' in action and "return 'needle'" in action:
                    call = ("rg_select", {**search("SCOUT-ASYNC-INTENT", "nothing", "0"),
                                          "mode": "async", "name": "async"})
            elif "No matching evidence in this search." in action:
                call = ("rg_select", search("SCOUT-SMOKE-INTENT", "nothing", "0"))
            elif not action:
                call = ("rg_select", search("Verify an empty result", "nothing", "1", "line"))

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Connection", "close")
        self.end_headers()

        def event(delta, reason=None):
            data = {"id": "offline", "object": "chat.completion.chunk", "created": 1,
                    "model": "offline", "choices": [{"index": 0, "delta": delta, "finish_reason": reason}]}
            self.wfile.write(("data: " + json.dumps(data) + "\n\n").encode())

        event({"role": "assistant"})
        event({"content": prose})
        if call:
            event({"tool_calls": [{"index": 0, "id": f"call_{len(frames)}", "type": "function",
                                  "function": {"name": call[0], "arguments": json.dumps(call[1])}}]}, "tool_calls")
        else:
            event({}, "stop")
        self.wfile.write(b"data: [DONE]\n\n")

server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
with TemporaryDirectory(prefix="herd-rg-smoke-") as home:
    home = Path(home)
    (home / "demo.py").write_text("def witness():\n    marker = 'found'\n    return 'needle'\n")
    (home / "models.yml").write_text(json.dumps({"providers":{"fixture":{
        "baseUrl": f"http://127.0.0.1:{server.server_port}/v1", "api":"openai-completions",
        "apiKey":"fixture", "models":[{"id":"offline","name":"Fixture","input":["text"],"contextWindow":100000,"maxTokens":4096}]}}}))
    if bash_smoke:
        (home / "config.yml").write_text("bash:\n  autoBackground:\n    enabled: true\n    thresholdMs: 300\nasync:\n  enabled: true\n")
    env = {"HOME": str(home), "PI_CODING_AGENT_DIR":str(home), "PATH": os.environ["PATH"], "TERM":"dumb"}
    command = [*sys.argv[1:], "--mode", "rpc", "--offline", "--provider", "fixture", "--model", "offline",
               "--cwd", str(home), "--session-dir", str(home / "sessions"), "--no-extensions", "--approval-mode", "yolo",
               "--extension", str(repo / "src/host/main.mjs")]
    if bash_smoke:
        command.extend(["--config", str(home / "config.yml")])
    with (home / "output").open("w+") as output:
        proc = subprocess.Popen(command, cwd=home, env=env, stdin=subprocess.PIPE, stdout=output, stderr=output, text=True)
        try:
            proc.stdin.write('{"id":"run","type":"prompt","message":"PRIVATE_PARENT_SMOKE_MARKER"}\n')
            proc.stdin.flush()
            assert finished.wait(12), (frames, (home / "output").read_text()[-4500:])
            assert sum(child for child, _, _, _ in frames) == (1 if bash_smoke else 2), frames
            assert not any(child and parent for child, _, _, parent in frames), frames
            assert not any("grep" in tools or "bash" in tools for _, _, tools, _ in frames), frames
            if bash_smoke:
                limit = time.monotonic() + 5
                while time.monotonic() < limit and (home / "executions").read_text() != "xy":
                    time.sleep(0.05)
                assert (home / "executions").read_text() == "xy", frames
                assert '"state":"running","jobId":' in (home / "output").read_text(), frames
                print("PASS: actual OMP executes each command once, returns Scout evidence, and auto-backgrounds native Bash")
            else:
                print("PASS: actual OMP fast-empty, isolated sync/async Scout, wake, tail AST body, and single search tool")
        finally:
            proc.terminate()
            proc.wait(timeout=5)
server.shutdown()

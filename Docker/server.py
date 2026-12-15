"""本机 WSL Docker 管理台。

只监听 127.0.0.1，通过 wsl.exe 调用指定发行版里的 docker。
启动：python server.py
浏览器打开 http://127.0.0.1:8787
"""

from __future__ import annotations

import json
import os
import re
import shlex
import subprocess
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "static"
CREATE_NO_WINDOW = 0x08000000

CONFIG = {
    "distro": os.environ.get("DOCKER_WSL_DISTRO", "Ubuntu-24.04"),
    "host": "127.0.0.1",
    "port": int(os.environ.get("DOCKER_UI_PORT", "8787")),
}

SNAPSHOT_SCRIPT = "\n".join(
    [
        "set -eu",
        "docker version --format '{{.Server.Version}}'",
        "printf '\\n__SPLIT__\\n'",
        "docker ps -a --format '{{json .}}'",
        "printf '\\n__SPLIT__\\n'",
        "docker images --format '{{json .}}'",
        "printf '\\n__SPLIT__\\n'",
        "docker system df --format '{{json .}}'",
    ]
)

CONTAINER_ACTION = re.compile(
    r"^/api/containers/([a-fA-F0-9]{12,64})/(start|stop|restart|remove)$"
)
CONTAINER_LOGS = re.compile(r"^/api/containers/([a-fA-F0-9]{12,64})/logs$")
CONTAINER_ITEM = re.compile(r"^/api/containers/([a-fA-F0-9]{12,64})$")
IMAGE_REMOVE = re.compile(r"^/api/images/([a-fA-F0-9]{12,64})/remove$")

ACTION_ARGS = {
    "start": ["start"],
    "stop": ["stop"],
    "restart": ["restart"],
    "remove": ["rm", "-f"],
}
ACTION_TIMEOUT = {"start": 30, "stop": 60, "restart": 60, "remove": 40}

MIME = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".svg": "image/svg+xml",
}


class DockerError(Exception):
    def __init__(self, message: str, status: int = 500):
        super().__init__(message)
        self.status = status


def decode(data: bytes) -> str:
    if not data:
        return ""
    for encoding in ("utf-8", "utf-16", "gbk"):
        try:
            return data.decode(encoding)
        except UnicodeDecodeError:
            continue
    return data.decode("utf-8", "replace")


def run_wsl(args: list[str], timeout: int, stdin: bytes | None = None) -> tuple[int, str, str]:
    command = ["wsl.exe", "-d", CONFIG["distro"], "--", *args]
    try:
        completed = subprocess.run(
            command,
            input=stdin,
            capture_output=True,
            timeout=timeout,
            creationflags=CREATE_NO_WINDOW,
        )
    except FileNotFoundError as exc:
        raise DockerError("找不到 wsl.exe，请确认已安装并启用 WSL。", 503) from exc
    except subprocess.TimeoutExpired as exc:
        raise DockerError("命令超时，Docker 还没有返回。", 504) from exc
    return completed.returncode, decode(completed.stdout), decode(completed.stderr)


def docker(args: list[str], timeout: int = 30) -> tuple[int, str, str]:
    return run_wsl(["docker", *args], timeout)


def json_lines(text: str) -> list[dict]:
    rows = []
    for line in text.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            rows.append(json.loads(line))
        except json.JSONDecodeError as exc:
            raise DockerError("Docker 返回了无法解析的内容。", 502) from exc
    return rows


def snapshot() -> dict:
    code, stdout, stderr = run_wsl(["bash", "-s"], timeout=40, stdin=SNAPSHOT_SCRIPT.encode())
    if code != 0:
        message = (stderr or stdout).strip() or "无法读取 Docker 状态"
        raise DockerError(message, 503)
    parts = stdout.split("__SPLIT__")
    if len(parts) < 4:
        raise DockerError("Docker 返回的内容不完整。", 502)
    return {
        "distro": CONFIG["distro"],
        "version": parts[0].strip(),
        "containers": [normalize_container(row) for row in json_lines(parts[1])],
        "images": [normalize_image(row) for row in json_lines(parts[2])],
        "disk": [normalize_disk(row) for row in json_lines(parts[3])],
    }


def stats() -> dict:
    code, stdout, stderr = docker(["stats", "--no-stream", "--format", "{{json .}}"], timeout=20)
    if code != 0:
        message = (stderr or stdout).strip() or "无法读取容器资源占用"
        raise DockerError(message, 503)
    return {"stats": [normalize_stat(row) for row in json_lines(stdout)]}


def container_logs(container_id: str, tail: int) -> dict:
    code, stdout, stderr = docker(
        ["logs", "--tail", str(tail), "--timestamps", container_id],
        timeout=30,
    )
    if code != 0:
        message = (stderr or stdout).strip() or "无法读取日志"
        raise DockerError(message, 400)
    text = stdout
    if stderr.strip():
        text = f"{stdout}{stderr}"
    return {"text": text}


def container_inspect(container_id: str) -> dict:
    code, stdout, stderr = docker(["inspect", container_id], timeout=20)
    if code != 0:
        message = (stderr or stdout).strip() or "找不到这个容器"
        raise DockerError(message, 404)
    try:
        payload = json.loads(stdout)
        data = payload[0]
    except (json.JSONDecodeError, IndexError, TypeError) as exc:
        raise DockerError("无法解析容器详情。", 502) from exc

    state = data.get("State") or {}
    config = data.get("Config") or {}
    host = data.get("HostConfig") or {}
    restart = host.get("RestartPolicy") or {}
    network_settings = data.get("NetworkSettings") or {}
    mounts = []
    for mount in data.get("Mounts") or []:
        mounts.append(
            {
                "type": mount.get("Type") or "",
                "name": mount.get("Name") or "",
                "source": mount.get("Source") or "",
                "destination": mount.get("Destination") or "",
                "rw": bool(mount.get("RW", True)),
            }
        )
    return {
        "id": data.get("Id") or container_id,
        "name": (data.get("Name") or "").lstrip("/"),
        "image": config.get("Image") or "",
        "status": state.get("Status") or "",
        "startedAt": state.get("StartedAt") or "",
        "finishedAt": state.get("FinishedAt") or "",
        "exitCode": state.get("ExitCode"),
        "restart": restart.get("Name") or "no",
        "entrypoint": config.get("Entrypoint") or [],
        "cmd": config.get("Cmd") or [],
        "ports": network_settings.get("Ports") or {},
        "networks": list((network_settings.get("Networks") or {}).keys()),
        "mounts": mounts,
    }


RESTARTS = {"no", "always", "unless-stopped", "on-failure"}
IMAGE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,254}$")
NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$")
ENV_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,127}$")
VOLUME_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$")
ABS_PATH_RE = re.compile(r"^/(?:[A-Za-z0-9._@+-]+/)*[A-Za-z0-9._@+-]+$")


def require_text(value, label: str, limit: int) -> str:
    if not isinstance(value, str):
        raise DockerError(f"{label}格式不正确", 400)
    text = value.strip()
    if len(text) > limit:
        raise DockerError(f"{label}太长", 400)
    return text


def valid_abs_path(path: str) -> bool:
    return bool(ABS_PATH_RE.fullmatch(path)) and ".." not in path.split("/")


def parse_ports(raw) -> list[dict]:
    if not isinstance(raw, list) or len(raw) > 20:
        raise DockerError("端口映射过多或格式不正确", 400)
    ports = []
    seen = set()
    for item in raw:
        if not isinstance(item, dict):
            raise DockerError("端口映射格式不正确", 400)
        try:
            host = int(item.get("host"))
            container = int(item.get("container"))
        except (TypeError, ValueError) as exc:
            raise DockerError("端口必须是 1 到 65535 的数字", 400) from exc
        protocol = item.get("protocol") or "tcp"
        if protocol not in {"tcp", "udp"} or not (1 <= host <= 65535 and 1 <= container <= 65535):
            raise DockerError("端口必须是 1 到 65535，协议只能是 tcp 或 udp", 400)
        key = (host, protocol)
        if key in seen:
            raise DockerError(f"主机端口 {host}/{protocol} 重复了", 400)
        seen.add(key)
        ports.append({"host": host, "container": container, "protocol": protocol})
    return ports


def parse_env(raw) -> list[dict]:
    if not isinstance(raw, list) or len(raw) > 40:
        raise DockerError("环境变量过多或格式不正确", 400)
    items = []
    seen = set()
    for item in raw:
        if not isinstance(item, dict):
            raise DockerError("环境变量格式不正确", 400)
        key = require_text(item.get("key", ""), "环境变量名", 128)
        value = item.get("value", "")
        if not isinstance(value, str) or len(value) > 4096 or "\n" in value or "\r" in value or "\x00" in value:
            raise DockerError(f"环境变量 {key or ''} 的值不正确", 400)
        if not ENV_KEY_RE.fullmatch(key):
            raise DockerError("环境变量名只能包含字母、数字和下划线，且不能以数字开头", 400)
        if key in seen:
            raise DockerError(f"环境变量 {key} 重复了", 400)
        seen.add(key)
        items.append({"key": key, "value": value})
    return items


def parse_volumes(raw) -> list[dict]:
    if not isinstance(raw, list) or len(raw) > 20:
        raise DockerError("数据卷过多或格式不正确", 400)
    items = []
    for item in raw:
        if not isinstance(item, dict):
            raise DockerError("数据卷格式不正确", 400)
        source = require_text(item.get("source", ""), "数据卷来源", 200)
        target = require_text(item.get("target", ""), "容器内路径", 200)
        source_ok = VOLUME_NAME_RE.fullmatch(source) or (source.startswith("/") and valid_abs_path(source))
        if not source_ok or not valid_abs_path(target):
            raise DockerError("数据卷来源填卷名或 WSL 绝对路径，容器内路径也要是绝对路径", 400)
        items.append({"source": source, "target": target})
    return items


def parse_command(raw) -> list[str]:
    if raw is None:
        return []
    text = require_text(raw, "启动命令", 500) if raw else ""
    if not isinstance(raw, str):
        raise DockerError("启动命令格式不正确", 400)
    if not text:
        return []
    try:
        parts = shlex.split(text, posix=True)
    except ValueError as exc:
        raise DockerError("启动命令的引号没有配对", 400) from exc
    if not parts or len(parts) > 30 or any(len(part) > 200 for part in parts):
        raise DockerError("启动命令太长", 400)
    return parts


def parse_deploy(body: bytes) -> dict:
    try:
        payload = json.loads(body.decode("utf-8") or "{}")
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise DockerError("部署参数无法解析", 400) from exc
    if not isinstance(payload, dict):
        raise DockerError("部署参数无法解析", 400)
    image = require_text(payload.get("image", ""), "镜像", 255)
    if not IMAGE_RE.fullmatch(image) or ".." in image:
        raise DockerError("镜像名不正确。示例：nginx:1.27", 400)
    name = require_text(payload.get("name", ""), "容器名称", 63)
    if not NAME_RE.fullmatch(name):
        raise DockerError("容器名称只能包含字母、数字、下划线、点和短横线", 400)
    restart = payload.get("restart") or "unless-stopped"
    if restart not in RESTARTS:
        raise DockerError("重启策略不正确", 400)
    return {
        "image": image,
        "name": name,
        "restart": restart,
        "pull": bool(payload.get("pull")),
        "ports": parse_ports(payload.get("ports") or []),
        "env": parse_env(payload.get("env") or []),
        "volumes": parse_volumes(payload.get("volumes") or []),
        "command": parse_command(payload.get("command") or ""),
    }


def deploy_container(spec: dict) -> dict:
    if spec["pull"]:
        mutate(["pull", spec["image"]], 180)
    args = ["run", "-d", "--name", spec["name"], "--restart", spec["restart"]]
    for port in spec["ports"]:
        args.extend(["-p", f"{port['host']}:{port['container']}/{port['protocol']}"])
    for item in spec["env"]:
        args.extend(["-e", f"{item['key']}={item['value']}"])
    for volume in spec["volumes"]:
        args.extend(["-v", f"{volume['source']}:{volume['target']}"])
    args.append(spec["image"])
    args.extend(spec["command"])
    print(f"部署 {spec['name']} <- {spec['image']}", flush=True)
    result = mutate(args, 120)
    return {"ok": True, "name": spec["name"], "id": result["output"]}


def mutate(args: list[str], timeout: int) -> dict:
    code, stdout, stderr = docker(args, timeout)
    if code != 0:
        message = (stderr or stdout).strip() or f"Docker 退出码 {code}"
        lowered = message.lower()
        status = 409 if any(token in lowered for token in ("conflict", "is using", "being used")) else 400
        raise DockerError(message, status)
    return {"ok": True, "output": stdout.strip()}


def normalize_container(row: dict) -> dict:
    return {
        "id": row.get("ID") or "",
        "name": row.get("Names") or "",
        "image": row.get("Image") or "",
        "state": (row.get("State") or "").lower(),
        "status": row.get("Status") or "",
        "health": row.get("HealthStatus") or "",
        "ports": row.get("Ports") or "",
        "created": row.get("CreatedAt") or "",
        "runningFor": row.get("RunningFor") or "",
        "networks": row.get("Networks") or "",
        "mounts": row.get("Mounts") or "",
        "command": row.get("Command") or "",
    }


def normalize_image(row: dict) -> dict:
    return {
        "id": row.get("ID") or "",
        "repository": row.get("Repository") or "",
        "tag": row.get("Tag") or "",
        "size": row.get("Size") or "",
        "created": row.get("CreatedSince") or "",
        "createdAt": row.get("CreatedAt") or "",
        "containers": row.get("Containers") or "0",
    }


def normalize_disk(row: dict) -> dict:
    return {
        "type": row.get("Type") or "",
        "size": row.get("Size") or "",
        "count": row.get("TotalCount") or "0",
        "active": row.get("Active") or "0",
        "reclaimable": row.get("Reclaimable") or "",
    }


def normalize_stat(row: dict) -> dict:
    return {
        "id": row.get("ID") or "",
        "name": row.get("Name") or "",
        "cpu": row.get("CPUPerc") or "",
        "mem": row.get("MemUsage") or "",
        "memPerc": row.get("MemPerc") or "",
        "net": row.get("NetIO") or "",
        "block": row.get("BlockIO") or "",
        "pids": row.get("PIDs") or "",
    }


def clamp_tail(raw: str | None) -> int:
    try:
        value = int(raw or "300")
    except ValueError:
        value = 300
    return max(20, min(value, 1000))


class Handler(BaseHTTPRequestHandler):
    server_version = "WslDockerUI/1.0"

    def log_message(self, fmt: str, *args) -> None:
        if self.path.startswith("/api"):
            super().log_message(fmt, *args)

    def do_GET(self) -> None:
        try:
            self.route_get()
        except DockerError as exc:
            self.send_json(exc.status, {"error": str(exc)})
        except Exception as exc:
            print(f"GET {self.path} 失败: {exc}", file=sys.stderr)
            self.send_json(500, {"error": "服务内部错误"})

    def do_POST(self) -> None:
        try:
            body = self.read_body()
            if body is None:
                return
            if self.headers.get("X-Docker-UI") != "1":
                self.send_json(403, {"error": "拒绝来自这个页面之外的操作"})
                return
            self.route_post(body)
        except DockerError as exc:
            self.send_json(exc.status, {"error": str(exc)})
        except Exception as exc:
            print(f"POST {self.path} 失败: {exc}", file=sys.stderr)
            self.send_json(500, {"error": "服务内部错误"})

    def route_get(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        if path == "/api/snapshot":
            self.send_json(200, snapshot())
            return
        if path == "/api/stats":
            self.send_json(200, stats())
            return
        logs_match = CONTAINER_LOGS.match(path)
        if logs_match:
            tail = clamp_tail(parse_qs(parsed.query).get("tail", [None])[0])
            self.send_json(200, container_logs(logs_match.group(1), tail))
            return
        item_match = CONTAINER_ITEM.match(path)
        if item_match:
            self.send_json(200, container_inspect(item_match.group(1)))
            return
        if path.startswith("/api/"):
            self.send_json(404, {"error": "没有这个接口"})
            return
        self.serve_static(path)

    def route_post(self, body: bytes) -> None:
        path = urlparse(self.path).path
        if path == "/api/deploy":
            self.send_json(200, deploy_container(parse_deploy(body)))
            return
        action_match = CONTAINER_ACTION.match(path)
        if action_match:
            container_id, action = action_match.groups()
            args = [*ACTION_ARGS[action], container_id]
            self.send_json(200, mutate(args, ACTION_TIMEOUT[action]))
            return
        image_match = IMAGE_REMOVE.match(path)
        if image_match:
            self.send_json(200, mutate(["rmi", image_match.group(1)], 60))
            return
        self.send_json(404, {"error": "没有这个操作"})

    def read_body(self) -> bytes | None:
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            self.send_json(400, {"error": "请求头无效"})
            return None
        if length < 0 or length > 1_000_000:
            self.send_json(413, {"error": "请求体过大"})
            return None
        if length:
            return self.rfile.read(length)
        return b""

    def serve_static(self, path: str) -> None:
        relative = "index.html" if path in ("", "/") else path.lstrip("/")
        candidate = (STATIC / relative).resolve()
        try:
            candidate.relative_to(STATIC)
        except ValueError:
            self.send_error(404)
            return
        if not candidate.is_file():
            self.send_error(404)
            return
        body = candidate.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", MIME.get(candidate.suffix, "application/octet-stream"))
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionAbortedError):
            pass

    def send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionAbortedError):
            pass


class Server(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def main() -> None:
    server = Server((CONFIG["host"], CONFIG["port"]), Handler)
    url = f"http://{CONFIG['host']}:{CONFIG['port']}"
    print("WSL Docker 管理台", flush=True)
    print(f"地址  {url}", flush=True)
    print(f"发行版  {CONFIG['distro']}", flush=True)
    print("按 Ctrl+C 停止", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()

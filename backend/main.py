from __future__ import annotations

import json
import os
import shutil
import subprocess
from typing import Any

import docker
from docker import DockerClient
from docker.errors import DockerException
from fastapi import FastAPI, HTTPException, WebSocket
from fastapi.middleware.cors import CORSMiddleware

from terminal import ContainerTerminalManager

app = FastAPI(title="Docker Manager", version="0.1.0")
terminal_manager = ContainerTerminalManager()

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


def get_client() -> DockerClient:
    try:
        client = docker.from_env()
        client.ping()
        return client
    except DockerException as exc:
        raise HTTPException(
            status_code=503,
            detail=f"Unable to connect to Docker daemon: {exc}",
        ) from exc


def _parse_percent(value: Any) -> float:
    if value is None:
        return 0.0
    text = str(value).strip().replace("%", "")
    try:
        return float(text)
    except ValueError:
        return 0.0


def _normalize_image_ref(image_ref: str | None) -> str | None:
    if not image_ref:
        return None
    ref = str(image_ref).strip()
    if not ref or ref in {"<none>:<none>", "<unknown>"}:
        return None
    return ref


def _parse_trivy_payload(payload: Any) -> dict[str, Any]:
    vulnerabilities: list[dict[str, Any]] = []
    if isinstance(payload, dict):
        for result in payload.get("Results") or []:
            if not isinstance(result, dict):
                continue
            vulns = result.get("Vulnerabilities") or []
            if isinstance(vulns, list):
                for vuln in vulns:
                    if isinstance(vuln, dict):
                        vulnerabilities.append(vuln)
    elif isinstance(payload, list):
        for item in payload:
            if isinstance(item, dict):
                for vuln in item.get("Vulnerabilities") or []:
                    if isinstance(vuln, dict):
                        vulnerabilities.append(vuln)

    severity_counts = {"critical": 0, "high": 0, "medium": 0, "low": 0, "unknown": 0}
    normalized_findings: list[dict[str, str]] = []
    for item in vulnerabilities:
        if not isinstance(item, dict):
            continue
        severity = str(item.get("Severity") or item.get("severity") or "unknown").strip().lower()
        if "critical" in severity:
            severity_counts["critical"] += 1
        elif "high" in severity:
            severity_counts["high"] += 1
        elif "medium" in severity:
            severity_counts["medium"] += 1
        elif "low" in severity:
            severity_counts["low"] += 1
        else:
            severity_counts["unknown"] += 1

        normalized_findings.append({
            "id": str(item.get("VulnerabilityID") or item.get("vulnerabilityID") or "unknown"),
            "severity": severity if severity else "unknown",
            "package": str(item.get("PkgName") or item.get("pkgName") or "unknown"),
            "installed": str(item.get("InstalledVersion") or item.get("installedVersion") or "unknown"),
            "fixed": str(item.get("FixedVersion") or item.get("fixedVersion") or "-"),
            "title": str(item.get("Title") or item.get("title") or "No title available"),
        })

    total = sum(severity_counts.values())
    if total == 0:
        status = "clean"
    elif severity_counts["critical"] > 0:
        status = "critical"
    elif severity_counts["high"] > 0:
        status = "high"
    elif severity_counts["medium"] > 0:
        status = "medium"
    else:
        status = "low"

    return {
        "available": True,
        "status": status,
        "total": total,
        "critical": severity_counts["critical"],
        "high": severity_counts["high"],
        "medium": severity_counts["medium"],
        "low": severity_counts["low"],
        "unknown": severity_counts["unknown"],
        "vulnerabilities": normalized_findings,
    }


def _run_trivy_scan(normalized_ref: str, server_url: str | None) -> dict[str, Any] | None:
    base_command = [
        "trivy",
        "image",
        "--format",
        "json",
        "--severity",
        "CRITICAL,HIGH,MEDIUM,LOW",
    ]

    attempts: list[list[str]] = []
    if server_url:
        attempts.append(base_command + ["--server", server_url, normalized_ref])
    attempts.append(base_command + [normalized_ref])

    for index, command in enumerate(attempts):
        try:
            trivy_result = subprocess.run(
                command,
                capture_output=True,
                text=True,
                check=False,
                timeout=90,
            )
            if trivy_result.returncode == 0 and (trivy_result.stdout or "").strip():
                payload = json.loads(trivy_result.stdout or "{}")
                summary = _parse_trivy_payload(payload)
                summary["image"] = normalized_ref
                return summary

            if index == 0 and trivy_result.returncode != 0:
                continue
        except (FileNotFoundError, OSError, json.JSONDecodeError):
            if index == 0:
                continue
            break

    return None


def _empty_security_summary(image_ref: str | None, *, available: bool = True, status: str = "unknown") -> dict[str, Any]:
    return {
        "available": available,
        "status": status,
        "total": 0,
        "critical": 0,
        "high": 0,
        "medium": 0,
        "low": 0,
        "unknown": 0,
        "image": image_ref,
    }


def get_container_security_summary(image_ref: str | None) -> dict[str, Any]:
    normalized_ref = _normalize_image_ref(image_ref)
    if not normalized_ref:
        return _empty_security_summary(None, available=False, status="unavailable")

    server_url = os.getenv("TRIVY_SERVER_URL") or os.getenv("TRIVY_URL")
    summary = _run_trivy_scan(normalized_ref, server_url)
    if summary:
        return summary

    trivy_present = shutil.which("trivy") is not None or bool(server_url)
    if trivy_present:
        return _empty_security_summary(normalized_ref, available=True, status="unknown")

    return _empty_security_summary(normalized_ref, available=False, status="unavailable")


def get_container_stats_map() -> dict[str, dict[str, float]]:
    stats_map: dict[str, dict[str, float]] = {}
    try:
        result = subprocess.run(
            ["docker", "stats", "--all", "--no-stream", "--format", "{{json .}}"],
            capture_output=True,
            text=True,
            check=False,
            timeout=20,
        )
        if result.returncode != 0 or not result.stdout.strip():
            return stats_map

        for line in result.stdout.splitlines():
            if not line.strip():
                continue
            try:
                item = json.loads(line)
            except json.JSONDecodeError:
                continue

            name = item.get("Name") or item.get("Container")
            if not name:
                continue

            stats_map[str(name)] = {
                "cpuPercent": _parse_percent(item.get("CPUPerc")),
                "memoryPercent": _parse_percent(item.get("MemPerc")),
            }
    except Exception:
        return stats_map

    return stats_map


def serialize_container(
    container: Any,
    stats: dict[str, float] | None = None,
    security_summary: dict[str, Any] | None = None,
) -> dict[str, Any]:
    container_attrs = getattr(container, "attrs", {}) or {}
    container_state = (container_attrs.get("State") or {}) if isinstance(container_attrs.get("State"), dict) else {}
    port_mapping = getattr(container, "ports", {}) or {}
    port_bindings: dict[str, list[str]] = {}
    for key, value in port_mapping.items():
        if not value:
            port_bindings[str(key)] = []
            continue

        formatted_values: list[str] = []
        for item in value:
            if not isinstance(item, dict):
                continue
            host_ip = str(item.get("HostIp") or "").strip()
            host_port = str(item.get("HostPort") or "").strip()
            if not host_port:
                continue
            if host_ip and host_ip not in {"0.0.0.0", "::"}:
                formatted_values.append(f"{host_ip}:{host_port}")
            else:
                formatted_values.append(host_port)
        port_bindings[str(key)] = formatted_values

    raw_status = str(container_state.get("Status") or getattr(container, "status", None) or "exited")
    normalized_status = raw_status.lower()
    state = "running" if normalized_status.startswith(("running", "restarting", "paused", "up")) else "stopped"

    container_stats = stats or {}
    image_obj = getattr(container, "image", None)
    image_tags = getattr(image_obj, "tags", []) or []
    image_name = image_tags[0] if image_tags else getattr(image_obj, "id", "<unknown>")

    return {
        "id": getattr(container, "id", None),
        "name": getattr(container, "name", None),
        "image": image_name,
        "status": raw_status,
        "state": state,
        "created": container_attrs.get("Created"),
        "ports": port_bindings,
        "labels": getattr(container, "labels", {}) or {},
        "command": (container_attrs.get("Config") or {}).get("Cmd", []),
        "cpuPercent": float(container_stats.get("cpuPercent", 0.0) or 0.0),
        "memoryPercent": float(container_stats.get("memoryPercent", 0.0) or 0.0),
        "security": security_summary
        or {
            "available": True,
            "status": "unknown",
            "total": 0,
            "critical": 0,
            "high": 0,
            "medium": 0,
            "low": 0,
            "unknown": 0,
            "image": image_name,
        },
    }


def serialize_image(image: Any) -> dict[str, Any]:
    image_attrs = getattr(image, "attrs", {}) or {}
    repo_tags = getattr(image, "tags", None) or ["<none>:<none>"]
    repo_tag = repo_tags[0] if repo_tags else "<none>:<none>"
    repository, separator, tag = repo_tag.partition(":")
    return {
        "id": getattr(image, "id", None),
        "repository": repository if separator else repo_tag,
        "tag": tag if separator else "latest",
        "tags": repo_tags,
        "size": image_attrs.get("Size", 0),
        "created": image_attrs.get("Created"),
    }


def serialize_volume(volume: Any) -> dict[str, Any]:
    volume_attrs = getattr(volume, "attrs", {}) or {}
    return {
        "name": volume_attrs.get("Name") or getattr(volume, "name", None),
        "driver": volume_attrs.get("Driver") or getattr(volume, "driver", None),
        "mountpoint": volume_attrs.get("Mountpoint") or getattr(volume, "mountpoint", None),
        "scope": volume_attrs.get("Scope") or getattr(volume, "scope", None),
        "created": volume_attrs.get("CreatedAt") or volume_attrs.get("Created"),
        "labels": volume_attrs.get("Labels") or {},
        "status": volume_attrs.get("Status") or {},
    }


def serialize_network(network: Any) -> dict[str, Any]:
    network_attrs = getattr(network, "attrs", {}) or {}
    containers = getattr(network, "containers", {}) or {}
    return {
        "id": getattr(network, "id", None),
        "name": getattr(network, "name", None),
        "driver": getattr(network, "driver", None) or network_attrs.get("Driver"),
        "scope": getattr(network, "scope", None) or network_attrs.get("Scope"),
        "internal": bool(getattr(network, "internal", False) or network_attrs.get("Internal", False)),
        "attachable": bool(getattr(network, "attachable", False) or network_attrs.get("Attachable", False)),
        "labels": getattr(network, "labels", {}) or network_attrs.get("Options", {}) or {},
        "containerCount": len(containers),
        "created": network_attrs.get("Created"),
    }


LAST_CONTAINER_STATS: dict[str, dict[str, float | int]] = {}


def _parse_percent(value: Any) -> float:
    if value is None:
        return 0.0
    text = str(value).strip().replace("%", "")
    try:
        return float(text)
    except ValueError:
        return 0.0


def get_resource_usage(client: DockerClient) -> dict[str, float | int]:
    try:
        result = subprocess.run(
            ["docker", "stats", "--all", "--no-stream", "--format", "{{json .}}"],
            capture_output=True,
            text=True,
            check=False,
            timeout=20,
        )
        if result.returncode == 0 and result.stdout.strip():
            cpu_total = 0.0
            memory_total = 0.0
            seen = 0

            for line in result.stdout.splitlines():
                if not line.strip():
                    continue
                try:
                    item = json.loads(line)
                except json.JSONDecodeError:
                    continue

                cpu_total += _parse_percent(item.get("CPUPerc"))
                memory_total += _parse_percent(item.get("MemPerc"))
                seen += 1

            if seen:
                return {
                    "cpuPercent": round(max(0.0, min(100.0, cpu_total / seen)), 2),
                    "memoryPercent": round(max(0.0, min(100.0, memory_total / seen)), 2),
                    "memoryUsedBytes": 0,
                    "memoryLimitBytes": 0,
                }
    except Exception:
        pass

    containers = client.containers.list()
    running_containers = [container for container in containers if str(container.status).lower().startswith("up")]

    total_cpu_percent = 0.0
    total_memory_used = 0
    total_memory_limit = 0
    host_total_memory = 0

    try:
        info = client.info()
        host_total_memory = int(info.get("MemTotal") or 0)
    except Exception:
        host_total_memory = 0

    for container in running_containers:
        try:
            stats = container.stats(stream=False)
        except Exception:
            continue

        cpu_stats = stats.get("cpu_stats", {})
        precpu_stats = stats.get("precpu_stats", {})
        memory_stats = stats.get("memory_stats", {})

        container_id = container.id
        previous = LAST_CONTAINER_STATS.get(container_id)

        cpu_usage = cpu_stats.get("cpu_usage", {})
        current_total_usage = cpu_usage.get("total_usage", 0) or 0
        previous_total_usage = previous.get("total_usage", 0) if previous else 0
        current_system = cpu_stats.get("system_cpu_usage", 0) or 0
        previous_system = previous.get("system_cpu_usage", 0) if previous else 0

        cpu_delta = current_total_usage - previous_total_usage
        system_delta = current_system - previous_system
        online_cpus = cpu_stats.get("online_cpus") or precpu_stats.get("online_cpus") or 1

        if previous and system_delta > 0 and cpu_delta >= 0:
            total_cpu_percent += (cpu_delta / system_delta) * float(online_cpus) * 100.0

        usage = memory_stats.get("usage") or 0
        limit = memory_stats.get("limit") or 0
        if usage:
            total_memory_used += usage
        if limit:
            total_memory_limit += limit

        LAST_CONTAINER_STATS[container_id] = {
            "total_usage": current_total_usage,
            "system_cpu_usage": current_system,
        }

    running_count = len(running_containers)
    cpu_percent = round(total_cpu_percent / running_count, 2) if running_count else 0.0
    if total_memory_limit > 0:
        memory_percent = round((total_memory_used / total_memory_limit) * 100, 2)
    elif host_total_memory > 0:
        memory_percent = round((total_memory_used / host_total_memory) * 100, 2)
    else:
        memory_percent = 0.0

    return {
        "cpuPercent": max(0.0, min(100.0, cpu_percent)),
        "memoryPercent": max(0.0, min(100.0, memory_percent)),
        "memoryUsedBytes": total_memory_used,
        "memoryLimitBytes": total_memory_limit or host_total_memory,
    }


@app.get("/api/health")
def health() -> dict[str, str]:
    get_client()
    return {"status": "ok"}


def _safe_serialize(items: list[Any], serializer: Any) -> list[dict[str, Any]]:
    output: list[dict[str, Any]] = []
    for item in items:
        try:
            output.append(serializer(item))
        except Exception:
            continue
    return output


@app.get("/api/dashboard")
def dashboard() -> dict[str, Any]:
    client = get_client()
    containers = client.containers.list(all=True)
    images = client.images.list()
    container_stats_map = get_container_stats_map()

    security_summary_map: dict[str, dict[str, Any]] = {}
    for container in containers:
        image_name = getattr(container, "image", None)
        if not image_name:
            container_attrs = getattr(container, "attrs", {}) or {}
            config = container_attrs.get("Config") or {}
            image_name = config.get("Image")
        ref = _normalize_image_ref(str(image_name) if image_name else None)
        if ref and ref not in security_summary_map:
            security_summary_map[ref] = get_container_security_summary(ref)

    running = sum(
        1
        for container in containers
        if str(getattr(container, "status", "")).lower().startswith(("running", "restarting", "paused", "up"))
    )
    stopped = len(containers) - running

    try:
        resource_usage = get_resource_usage(client)
    except Exception:
        resource_usage = {
            "cpuPercent": 0.0,
            "memoryPercent": 0.0,
            "memoryUsedBytes": 0,
            "memoryLimitBytes": 0,
        }

    try:
        volumes = client.volumes.list()
    except Exception:
        volumes = []

    try:
        networks = client.networks.list()
    except Exception:
        networks = []

    def serialize_dashboard_container(container: Any) -> dict[str, Any]:
        name = getattr(container, "name", None)
        stats = container_stats_map.get(name) or container_stats_map.get(getattr(container, "id", "")) or {}
        image_name = getattr(container, "image", None)
        if not image_name:
            container_attrs = getattr(container, "attrs", {}) or {}
            config = container_attrs.get("Config") or {}
            image_name = config.get("Image")
        safe_ref = _normalize_image_ref(str(image_name) if image_name else None)
        return serialize_container(container, stats, security_summary_map.get(safe_ref) if safe_ref else None)

    return {
        "summary": {
            "totalContainers": len(containers),
            "running": running,
            "stopped": stopped,
            "totalImages": len(images),
            "totalVolumes": len(volumes),
            "totalNetworks": len(networks),
        },
        "system": resource_usage,
        "containers": _safe_serialize(containers, serialize_dashboard_container),
        "images": _safe_serialize(images, serialize_image),
        "volumes": _safe_serialize(volumes, serialize_volume),
        "networks": _safe_serialize(networks, serialize_network),
    }


@app.get("/api/containers")
def list_containers() -> dict[str, Any]:
    client = get_client()
    containers = client.containers.list(all=True)
    container_stats_map = get_container_stats_map()
    security_summary_map: dict[str, dict[str, Any]] = {}
    for container in containers:
        image_name = getattr(container, "image", None)
        if not image_name:
            container_attrs = getattr(container, "attrs", {}) or {}
            config = container_attrs.get("Config") or {}
            image_name = config.get("Image")
        ref = _normalize_image_ref(str(image_name) if image_name else None)
        if ref and ref not in security_summary_map:
            security_summary_map[ref] = get_container_security_summary(ref)

    return {
        "containers": [
            serialize_container(
                container,
                container_stats_map.get(container.name) or container_stats_map.get(container.id) or {},
                security_summary_map.get(
                    _normalize_image_ref(str(getattr(container, 'image', None)) if getattr(container, 'image', None) else None)
                )
                if _normalize_image_ref(str(getattr(container, 'image', None)) if getattr(container, 'image', None) else None)
                else None,
            )
            for container in containers
        ]
    }


@app.get("/api/images")
def list_images() -> dict[str, Any]:
    client = get_client()
    images = client.images.list()
    return {"images": [serialize_image(image) for image in images]}


@app.get("/api/volumes")
def list_volumes() -> dict[str, Any]:
    client = get_client()
    return {"volumes": [serialize_volume(volume) for volume in client.volumes.list()]}


@app.get("/api/networks")
def list_networks() -> dict[str, Any]:
    client = get_client()
    return {"networks": [serialize_network(network) for network in client.networks.list()]}


@app.post("/api/networks")
def create_network(payload: dict[str, Any]) -> dict[str, str]:
    client = get_client()
    name = str(payload.get("name") or "").strip()
    if not name:
        raise HTTPException(status_code=400, detail="Network name is required")

    driver = str(payload.get("driver") or "bridge").strip() or "bridge"
    internal = bool(payload.get("internal", False))
    attachable = bool(payload.get("attachable", False))

    network = client.networks.create(
        name=name,
        driver=driver,
        internal=internal,
        attachable=attachable,
    )
    return {"status": "created", "network": network.name, "id": network.id}


@app.post("/api/networks/{network_id}/{action}")
def manage_network(network_id: str, action: str) -> dict[str, str]:
    client = get_client()
    network = client.networks.get(network_id)

    if action == "remove":
        network.remove()
        return {"status": "removed", "network": network.name}

    raise HTTPException(status_code=400, detail=f"Unsupported action: {action}")


@app.post("/api/images/pull")
def pull_image(payload: dict[str, str]) -> dict[str, str]:
    client = get_client()
    repository = (payload.get("repository") or "").strip()
    tag = (payload.get("tag") or "latest").strip() or "latest"
    if not repository:
        raise HTTPException(status_code=400, detail="Image repository is required")

    image = client.images.pull(repository, tag=tag)
    return {"status": "pulled", "image": image.tags[0] if image.tags else f"{repository}:{tag}"}


@app.post("/api/images/scan")
def scan_image(payload: dict[str, str]) -> dict[str, Any]:
    image_ref = (payload.get("image") or payload.get("repository") or "").strip()
    if not image_ref:
        raise HTTPException(status_code=400, detail="Image reference is required")

    normalized_ref = _normalize_image_ref(image_ref)
    if not normalized_ref:
        raise HTTPException(status_code=400, detail="Image reference is invalid")

    server_url = os.getenv("TRIVY_SERVER_URL") or os.getenv("TRIVY_URL")
    summary = _run_trivy_scan(normalized_ref, server_url)
    if summary:
        return {
            "status": "ok",
            "image": normalized_ref,
            "summary": summary,
            "command": f"trivy image {normalized_ref}",
        }

    return {
        "status": "unavailable",
        "image": normalized_ref,
        "summary": {
            "available": False,
            "status": "unavailable",
            "total": 0,
            "critical": 0,
            "high": 0,
            "medium": 0,
            "low": 0,
            "unknown": 0,
            "image": normalized_ref,
        },
        "command": f"trivy image {normalized_ref}",
    }


@app.post("/api/images/{image_id}/{action}")
def manage_image(image_id: str, action: str) -> dict[str, str]:
    client = get_client()
    image = client.images.get(image_id)

    if action == "remove":
        image.remove(force=True)
        return {"status": "removed", "image": image_id}

    raise HTTPException(status_code=400, detail=f"Unsupported action: {action}")


@app.get("/api/containers/{container_id}/logs")
def container_logs(container_id: str, tail: int = 200) -> dict[str, str]:
    client = get_client()
    container = client.containers.get(container_id)
    logs = container.logs(tail=tail).decode("utf-8", errors="replace")
    return {"container": container.name, "logs": logs}


@app.post("/api/containers/{container_id}/{action}")
def manage_container(container_id: str, action: str) -> dict[str, str]:
    client = get_client()
    container = client.containers.get(container_id)

    if action == "start":
        container.start()
    elif action == "stop":
        container.stop()
    elif action == "restart":
        container.restart()
    elif action == "remove":
        container.remove(force=True)
    else:
        raise HTTPException(status_code=400, detail=f"Unsupported action: {action}")

    return {"status": action, "container": container.name}


@app.websocket("/api/containers/{container_id}/terminal")
async def container_terminal(websocket: WebSocket, container_id: str) -> None:
    try:
        client = get_client()
        container = client.containers.get(container_id)
        if str(container.status).lower() not in {"running", "restarting", "paused", "up"}:
            await websocket.accept()
            await websocket.send_text("\r\nThis container is not running, so no interactive shell is available.\r\n")
            await websocket.close(code=1011)
            return
    except HTTPException:
        raise
    except Exception as exc:  # pragma: no cover
        raise HTTPException(status_code=404, detail=f"Container not found: {container_id}") from exc

    await terminal_manager.open_shell(container_id, websocket)


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("main:app", host="0.0.0.0", port=8000, reload=True)

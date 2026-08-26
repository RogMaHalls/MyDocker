from __future__ import annotations

import asyncio
import os
import pty
import select
import subprocess
import threading

from fastapi import WebSocket, WebSocketDisconnect


class ContainerTerminalManager:
    def __init__(self) -> None:
        self._connections: dict[str, set[WebSocket]] = {}

    @staticmethod
    def _get_shell_command() -> list[str]:
        return [
            "/bin/sh",
            "/bin/bash",
            "sh",
            "bash",
        ]

    def connect(self, container_id: str, websocket: WebSocket) -> None:
        self._connections.setdefault(container_id, set()).add(websocket)

    def disconnect(self, container_id: str, websocket: WebSocket) -> None:
        connections = self._connections.get(container_id, set())
        connections.discard(websocket)
        if not connections:
            self._connections.pop(container_id, None)

    async def open_shell(self, container_id: str, websocket: WebSocket) -> None:
        loop = asyncio.get_running_loop()
        await websocket.accept()
        self.connect(container_id, websocket)

        proc = None
        master_fd = None
        shell_error = None

        try:
            master_fd, slave_fd = pty.openpty()
            shell_candidates = self._get_shell_command()
            last_error = None

            for shell in shell_candidates:
                try:
                    proc = subprocess.Popen(
                        ["docker", "exec", "-it", container_id, shell],
                        stdin=slave_fd,
                        stdout=slave_fd,
                        stderr=slave_fd,
                        close_fds=True,
                    )
                    break
                except FileNotFoundError as exc:
                    last_error = exc
                    continue
                except OSError as exc:
                    last_error = exc
                    continue

            if proc is None:
                shell_error = last_error or RuntimeError("Unable to start a shell in this container")
                raise shell_error

            os.close(slave_fd)

            def forward_output() -> None:
                nonlocal proc
                while True:
                    if master_fd is None:
                        break
                    ready, _, _ = select.select([master_fd], [], [], 0.1)
                    if not ready:
                        if proc is not None and proc.poll() is not None:
                            break
                        continue
                    try:
                        data = os.read(master_fd, 4096)
                    except OSError:
                        break
                    if not data:
                        break
                    payload = data.decode('utf-8', errors='replace')
                    loop.call_soon_threadsafe(lambda: asyncio.create_task(websocket.send_text(payload)))

                try:
                    loop.call_soon_threadsafe(lambda: asyncio.create_task(websocket.close()))
                except RuntimeError:
                    pass

            thread = threading.Thread(target=forward_output, daemon=True)
            thread.start()

            while True:
                message = await websocket.receive_text()
                if not message:
                    continue
                if master_fd is not None:
                    try:
                        os.write(master_fd, message.encode('utf-8'))
                    except OSError:
                        break
        except WebSocketDisconnect:
            pass
        except Exception as exc:
            shell_error = exc
            try:
                await websocket.send_text(f"\r\nUnable to open terminal: {exc}\r\n")
            except RuntimeError:
                pass
            await websocket.close(code=1011)
        finally:
            self.disconnect(container_id, websocket)
            if master_fd is not None:
                try:
                    os.close(master_fd)
                except OSError:
                    pass
            if proc is not None and proc.poll() is None:
                proc.terminate()

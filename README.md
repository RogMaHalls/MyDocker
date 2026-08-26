# MyDocker

A lightweight Docker control plane with a Python FastAPI backend and a React frontend.

## Features

- View all Docker containers and images
- See running vs. stopped container counts
- Start, stop, restart, and remove containers
- Check open-source Trivy vulnerability posture for each container image
- Minimal dashboard inspired by Docker Desktop and Rancher Desktop

## Requirements

- Docker Desktop or a Docker daemon running locally
- Python 3.11+
- Node.js 18+

## Run with Docker Compose

This is the easiest way to run the full app.

```bash
docker compose up --build
```

Then open:

- Frontend: http://localhost:5173
- Backend health check: http://localhost:8000/api/health

### Container vulnerability checks

The app scans each container image with Trivy, which is the open-source vulnerability scanner used for the dashboard. If Trivy is not installed or an image cannot be scanned, the UI shows the vulnerability status as unavailable rather than depending on a Docker Scout-only workflow.

### Attach to an interactive shell inside a container

```bash
docker compose exec backend sh
```

```bash
docker compose exec frontend sh
```

This gives you an interactive terminal inside the running container itself.

To stop it:

```bash
docker compose down
```

To rebuild without cache:

```bash
docker compose up --build --force-recreate
```

## Run locally for development

### 1) Backend

```bash
cd backend
../.venv/Scripts/python.exe -m pip install -r requirements.txt
../.venv/Scripts/python.exe -m uvicorn main:app --reload --host 0.0.0.0 --port 8000
```

### 2) Frontend

```bash
cd frontend
npm install
npm run dev -- --host 0.0.0.0
```

Then open http://localhost:5173

## Notes

- The frontend proxies `/api/*` requests to `http://localhost:8000` in local dev mode.
- In Docker Compose, the frontend talks to the backend using the internal service name `backend:8000`.
- The backend connects to the local Docker engine by mounting the Docker socket (`/var/run/docker.sock`).
- For Linux/macOS, Docker Desktop or a running Docker daemon is required.

$backend = "C:\Users\bryan\MyDocker\.venv\Scripts\python.exe"
$frontend = "C:\Users\bryan\MyDocker\frontend"

Start-Process powershell -ArgumentList "-NoExit", "-Command", "cd '$frontend'; npm run dev -- --host 0.0.0.0"
Start-Process powershell -ArgumentList "-NoExit", "-Command", "cd 'C:\Users\bryan\MyDocker'; & '$backend' -m uvicorn backend.main:app --host 0.0.0.0 --port 8000 --reload"

Write-Host "Backend and frontend have been started in separate terminals."
Write-Host "Open http://localhost:5173"

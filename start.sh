#!/bin/bash

echo ""
echo "  ╔════════════════════════════════════════════════════════╗"
echo "  ║   llm-team-proxy-switcher - One-click Start           ║"
echo "  ╚════════════════════════════════════════════════════════╝"
echo ""

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

# ─── Check Node.js ────────────────────────────────────────────
if ! command -v node &> /dev/null; then
    echo "  [ERROR] Node.js not found. Please install Node.js first."
    echo "  Download: https://nodejs.org/"
    echo ""
    exit 1
fi

echo "  Node.js: $(node -v)"
echo ""

# ─── Check dependencies ────────────────────────────────────────
if [ ! -d "$SCRIPT_DIR/node_modules" ]; then
    echo "  [INFO] Dependencies not found, installing..."
    echo ""

    if ! command -v npm &> /dev/null; then
        echo "  [ERROR] npm not found. Please install Node.js properly."
        echo "  Download: https://nodejs.org/"
        echo ""
        exit 1
    fi

    cd "$SCRIPT_DIR"

    # Try to install with visible progress
    echo "  [INFO] Running npm install (may take 1-3 min on first run)..."
    echo ""

    # --build-from-source: compile better-sqlite3 locally, no GitHub download needed
    # This is critical for servers without GitHub access (e.g. China mainland)
    if npm install --build-from-source; then
        echo ""
        echo "  [OK] Dependencies installed successfully."
    else
        echo "  [ERROR] Failed to install dependencies."
        echo ""
        echo "  Common fixes:"
        echo "    - npm mirror: npm config set registry https://registry.npmmirror.com"
        echo "    - Build tools required (better-sqlite3 compiles from source):"
        echo "      Linux:  apt install -y build-essential python3"
        echo "      macOS:  xcode-select --install"
        echo "      Win:    Install Visual Studio Build Tools (C++ workload)"
        echo ""
        exit 1
    fi
    echo ""
fi

# ─── Ensure data directory exists ──────────────────────────────
mkdir -p "$SCRIPT_DIR/data"

# ── Check config.json ─────────────────────────────────────────
if [ ! -f "$SCRIPT_DIR/config.json" ]; then
    echo "  [WARN] config.json not found, creating default..."
    cat > "$SCRIPT_DIR/config.json" << 'EOF'
{
  "port": 9982,
  "bind": "0.0.0.0",
  "upstream": "",
  "providers": []
}
EOF
    echo "  [INFO] Default config.json created. Please edit it before use."
    echo ""
fi

# ─── PID / Log paths ───────────────────────────────────────────
PID_FILE="$SCRIPT_DIR/llm-proxy.pid"
LOG_DIR="$SCRIPT_DIR/log"
LOG_FILE="$LOG_DIR/llm-proxy.log"

# Read the configured port from config.json (fallback to 9982).
# Uses node for robust JSON parsing; config.json may contain // comments.
PORT=$(node -e "const fs=require('fs');try{let s=fs.readFileSync('$SCRIPT_DIR/config.json','utf8').replace(/^\\s*\\/\\/.*$/gm,'').replace(/\\/\\*[\\s\\S]*?\\*\\//g,'');const c=JSON.parse(s);process.stdout.write(String(c.port||9982));}catch(e){process.stdout.write('9982');}" 2>/dev/null)

# Check whether a process is currently listening on $PORT.
port_in_use() {
    if command -v ss &> /dev/null; then
        ss -tlnp 2>/dev/null | grep -qE ":$PORT[[:space:]]" && return 0
    elif command -v lsof &> /dev/null; then
        lsof -i ":$PORT" -sTCP:LISTEN &> /dev/null && return 0
    elif command -v netstat &> /dev/null; then
        netstat -tlnp 2>/dev/null | grep -qE ":$PORT[[:space:]]" && return 0
    fi
    return 1
}

# Print which process holds the port (best-effort, for diagnostics).
port_holder() {
    if command -v ss &> /dev/null; then
        ss -tlnp 2>/dev/null | grep -E ":$PORT[[:space:]]"
    elif command -v lsof &> /dev/null; then
        lsof -i ":$PORT" -sTCP:LISTEN 2>/dev/null
    elif command -v netstat &> /dev/null; then
        netstat -tlnp 2>/dev/null | grep -E ":$PORT[[:space:]]"
    fi
}

stop_proxy() {
    local stopped=0
    if [ -f "$PID_FILE" ]; then
        PID=$(cat "$PID_FILE")
        if kill -0 "$PID" 2>/dev/null; then
            kill "$PID"
            sleep 1
            kill -0 "$PID" 2>/dev/null && kill -9 "$PID" 2>/dev/null
            echo "  [OK] Proxy stopped (PID $PID)."
            stopped=1
        else
            echo "  [INFO] Proxy process $PID not running."
        fi
        rm -f "$PID_FILE"
    fi

    # Fallback: the PID file may be stale/missing while a leaked process still
    # holds the port (e.g. `node proxy.js` started directly in another terminal).
    # Free the port so a subsequent start won't fail with EADDRINUSE.
    if port_in_use; then
        if command -v fuser &> /dev/null; then
            fuser -k "${PORT}/tcp" 2>/dev/null
            sleep 1
            echo "  [OK] Freed port $PORT (killed leaked listener)."
            stopped=1
        else
            echo "  [WARN] Port $PORT is still in use but 'fuser' is unavailable."
            echo "         Install psmisc (apt/yum install psmisc) or kill manually:"
            port_holder | sed 's/^/         /'
        fi
    fi

    if [ "$stopped" = 0 ]; then
        echo "  [INFO] No running proxy found."
    fi
}

# ─── Stop command ──────────────────────────────────────────────
if [ "$1" = "--stop" ] || [ "$1" = "-s" ]; then
    stop_proxy
    echo ""
    exit 0
fi

# ─── Restart command ───────────────────────────────────────────
if [ "$1" = "--restart" ] || [ "$1" = "-r" ]; then
    stop_proxy
    echo "  Restarting in background..."
    "$0" -d
    exit 0
fi

# ── Background mode? ──────────────────────────────────────────
BACKGROUND=false
if [ "$1" = "-d" ] || [ "$1" = "--daemon" ]; then
    BACKGROUND=true
fi

# ─── Stop if already running ───────────────────────────────────
if [ -f "$PID_FILE" ]; then
    OLD_PID=$(cat "$PID_FILE")
    if kill -0 "$OLD_PID" 2>/dev/null; then
        echo "  [INFO] Proxy already running (PID $OLD_PID)."
        echo "  Stop it first: ./start.sh --stop"
        echo ""
        exit 0
    else
        rm -f "$PID_FILE"
    fi
fi

# ─── Detect a leaked process still holding the port ─────────────
# The PID file can go stale (manual kill, reboot, a foreground `node proxy.js`
# left running in another terminal), so also check the port itself. This
# prevents the ugly EADDRINUSE crash when the PID file is missing/out of date.
if port_in_use; then
    echo "  [WARN] Port $PORT is already in use, but no PID file was found."
    echo "  [INFO] A proxy process may be running in another session:"
    port_holder | sed 's/^/         /'
    echo "  [INFO] To stop it:  ./start.sh --stop   (if it was started via this script)"
    echo "         Or manually:  kill <PID>  /  fuser -k $PORT/tcp"
    echo ""
    echo "  [INFO] Exiting to avoid a port conflict. Change \"port\" in config.json"
    echo "         if you want to run a second instance on a different port."
    echo ""
    exit 1
fi

# ─── Start ─────────────────────────────────────────────────────
if [ "$BACKGROUND" = true ]; then
    mkdir -p "$LOG_DIR"
    cd "$SCRIPT_DIR"
    nohup node proxy.js > "$LOG_FILE" 2>&1 &
    NEW_PID=$!
    echo "$NEW_PID" > "$PID_FILE"
    echo "  [OK] Proxy started in background (PID $NEW_PID)."
    echo "  Log:   $LOG_FILE"
    echo "  Stop:  ./start.sh --stop"
    echo "  View:  tail -f $LOG_FILE"
    echo ""
else
    cd "$SCRIPT_DIR"
    node proxy.js
    echo ""
    echo "  [INFO] Proxy stopped."
fi

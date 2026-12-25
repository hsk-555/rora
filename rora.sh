#!/data/data/com.termux/files/usr/bin/bash
# rora: control Rora.  rora start | stop | restart | status | logs | test <job> | send "text" | telegram | edit | ip
D=~/rora
pid_matches() {
  local p="$1" expected="$2"
  [ -n "$p" ] && kill -0 "$p" 2>/dev/null || return 1
  if [ -r "/proc/$p/cmdline" ]; then
    tr '\0' ' ' < "/proc/$p/cmdline" | grep -qF "$expected"
  else
    return 0
  fi
}
expected_cmd() {
  case "$1" in
    jobs) echo "rora.mjs" ;;
    movies) echo "movies.mjs" ;;
    *) echo "$1" ;;
  esac
}
alive() {
  local p
  p=$(cat "$D/$1.pid" 2>/dev/null) || return 1
  pid_matches "$p" "$(expected_cmd "$1")"
}
start1() { # name, command...
  local n=$1; shift
  if alive "$n"; then echo "• $n already running"; return; fi
  rm -f "$D/$n.pid"
  (cd "$D" && setsid nohup "$@" > "$D/$n.out" 2>&1 < /dev/null & echo $! > "$D/$n.pid")
  sleep 1; alive "$n" && echo "✓ $n started" || { echo "✗ $n failed:"; tail -5 "$D/$n.out"; }
}
stop1() {
  local n=$1 p i
  if ! alive "$n"; then rm -f "$D/$n.pid"; return; fi
  p=$(cat "$D/$n.pid")
  kill "$p" 2>/dev/null || true
  for i in 1 2 3 4 5 6 7 8 9 10; do
    kill -0 "$p" 2>/dev/null || break
    sleep 0.5
  done
  if kill -0 "$p" 2>/dev/null; then
    kill -9 "$p" 2>/dev/null || true
    sleep 0.2
  fi
  rm -f "$D/$n.pid"
  echo "✓ $n stopped"
}
ip() { command -v termux-wifi-connectioninfo >/dev/null && termux-wifi-connectioninfo 2>/dev/null | grep -o '"ip": "[^"]*' | cut -d'"' -f4; }
case "$1" in
  start)   termux-wake-lock 2>/dev/null; start1 jobs node rora.mjs; start1 movies node movies.mjs ;;
  stop)    stop1 jobs; stop1 movies ;;
  restart) "$0" stop; sleep 1; "$0" start ;;
  status)  for n in jobs movies; do alive $n && echo "✓ $n running" || echo "✗ $n stopped"; done
           i=$(ip); [ -n "$i" ] && echo "Movies page: http://$i:8090"
           tail -3 "$D/rora.log" 2>/dev/null ;;
  logs)    tail -n "${2:-30}" "$D/rora.log" ;;
  test)    cd "$D" && node rora.mjs test "$2" ;;
  send)    cd "$D" && node rora.mjs send "$2" ;;
  telegram) cd "$D" && node rora.mjs telegram "$2" && { alive jobs && "$0" restart; true; } ;;
  edit)    ${EDITOR:-nano} "$D/config.json" && "$0" restart ;;
  ip)      ip ;;
  *) echo "rora start | stop | restart | status | logs [n] | test <psc|watch|price|morning|reminders|net|heat> | send \"text\" | telegram | edit | ip" ;;
esac

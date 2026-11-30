# What this computer serves web pages on: every TCP port one of your programs listens on that
# answers http://localhost:<port>/ with HTML. One line each, tab-separated:
#   port  address  pid  program  folder  page title
# The Servers panel runs it with `sh -c` here and on each connected machine (Linux and macOS;
# needs curl). It reads ports with ss, else lsof, and a program's folder from /proc or lsof.
# Ports are asked at once, 1.5 s each at most.

found() {
  # port address pid program
  case "$4" in chrome|chromium*|*Chrome*|msedge|brave*|ssh|sshd|herdr*|hc) return ;; esac
  folder=""
  if [ -r "/proc/$3/cwd" ]; then folder=$(readlink "/proc/$3/cwd" 2>/dev/null)
  elif command -v lsof >/dev/null 2>&1; then folder=$(lsof -a -p "$3" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1)
  fi
  body=$(mktemp 2>/dev/null) || return
  type=$(curl -s -m 1.5 -o "$body" -w '%{content_type}' "http://localhost:$1/" 2>/dev/null)
  case "$type" in
    text/html*)
      title=$(head -c 65536 "$body" | tr '\n\r\t' '   ' | sed -n 's/.*<[Tt][Ii][Tt][Ll][Ee][^>]*>\([^<]*\)<.*/\1/p' | head -n 1)
      printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4" "$folder" "$title" ;;
  esac
  rm -f "$body"
}

command -v curl >/dev/null 2>&1 || exit 0
if command -v ss >/dev/null 2>&1; then
  ss -ltnpH 2>/dev/null | {
    seen=" "
    while read -r _ _ _ local _ users; do
      pid=$(printf '%s' "$users" | sed -n 's/.*pid=\([0-9]*\).*/\1/p')
      [ -n "$pid" ] || continue
      name=$(printf '%s' "$users" | sed -n 's/^users:(("\([^"]*\)".*/\1/p')
      port=${local##*:}; addr=${local%:*}
      case "$seen" in *" $port "*) continue ;; esac
      seen="$seen$port "
      found "$port" "$addr" "$pid" "$name" &
    done
    wait
  }
elif command -v lsof >/dev/null 2>&1; then
  lsof -nP -iTCP -sTCP:LISTEN -Fpcn 2>/dev/null | {
    seen=" "
    while read -r line; do
      case "$line" in
        p*) pid=${line#p} ;;
        c*) name=${line#c} ;;
        n*) local=${line#n}; port=${local##*:}; addr=${local%:*}
            case "$seen" in *" $port "*) continue ;; esac
            seen="$seen$port "
            found "$port" "$addr" "$pid" "$name" & ;;
      esac
    done
    wait
  }
fi
exit 0

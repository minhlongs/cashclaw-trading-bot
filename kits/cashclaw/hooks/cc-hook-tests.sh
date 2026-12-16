#!/bin/bash
# cc-hook-tests.sh — regression suite for the CashClaw Metal Kit PreToolUse
# hooks (issue #88, review-fix round). Run: bash kits/cashclaw/hooks/cc-hook-tests.sh
#
# Covers every block class, every bypass regression from the isolated review
# (findings 1-4), the fail-closed paths, and the allow classes — including
# `kill <live llama pid>` → blocked (PolyKit's shared :8090 backend must
# survive). Read-only with respect to the repo and the running stack: it only
# pipes JSON payloads into the hooks and asserts exit codes. Exits non-zero
# if any assertion fails.
set -u
HOOKS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$HOOKS_DIR/../../.." && pwd)"
GUARD="$HOOKS_DIR/cc-paper-only-guard.cjs"
RELAY="$HOOKS_DIR/cc-metal-relay.cjs"
DATAHOME_GUARD="$HOOKS_DIR/cc-data-home-guard.cjs"
PASS=0; FAIL=0

run_hook() { # $1=hook $2=json-payload  -> echoes exit code
  printf '%s' "$2" | node "$1" 2>/dev/null
  echo $?
}

# Data-home guard runs against a throwaway data home (never the real one).
# HOME is redirected too so `~/...` targets expand INTO the fake home —
# otherwise tilde tests would silently point at the real home and never
# exercise the expansion path. OUTSIDE_HOME is a separate mktemp dir used
# for symlink-escape tests: symlinks must live OUTSIDE the fake home so a
# lexical resolver cannot accidentally land inside it (tautology guard).
FAKE_HOME=$(mktemp -d /tmp/cc-datahome-test.XXXXXX)
OUTSIDE_HOME=$(mktemp -d /tmp/cc-datahome-outside.XXXXXX)
trap 'rm -rf "$FAKE_HOME" "$OUTSIDE_HOME"' EXIT
run_dhg() { # $1=json-payload -> echoes exit code
  printf '%s' "$1" | HOME="$FAKE_HOME" CASHCLAW_DATA_HOME="$FAKE_HOME" CASHCLAW_STATE_DIR="$FAKE_HOME/state" node "$DATAHOME_GUARD" 2>/dev/null
  echo $?
}
write_payload() { # $1=file_path
  node -e 'const p=process.argv[1];process.stdout.write(JSON.stringify({tool_name:"Write",tool_input:{file_path:p,content:"x"}}))' "$1"
}

expect() { # $1=expected $2=label $3=actual
  if [ "$1" = "$3" ]; then PASS=$((PASS+1)); echo "  ok   [$3] $2";
  else FAIL=$((FAIL+1)); echo "  FAIL [got $3 want $1] $2"; fi
}

payload() { # $1=command -> JSON
  node -e 'const c=process.argv[1];process.stdout.write(JSON.stringify({tool_name:"Bash",tool_input:{command:c}}))' "$1"
}

echo "== cc-paper-only-guard: block classes =="
expect 2 "wrangler r2 put"            "$(run_hook $GUARD "$(payload 'wrangler r2 object put bucket/key --file x')")"
expect 2 "db:apply:remote"            "$(run_hook $GUARD "$(payload 'npm run db:apply:remote')")"
expect 2 "wrangler d1 --remote"       "$(run_hook $GUARD "$(payload 'wrangler d1 migrations apply cashclaw-db --remote')")"
expect 2 "wrangler login"             "$(run_hook $GUARD "$(payload 'wrangler login')")"
expect 2 "wrangler whoami"            "$(run_hook $GUARD "$(payload 'wrangler whoami')")"
expect 2 "wrangler logout"            "$(run_hook $GUARD "$(payload 'wrangler logout')")"
expect 2 "LIVE_TRADING env"           "$(run_hook $GUARD "$(payload 'LIVE_TRADING_ENABLED=1 node bot.js')")"
expect 2 "--live flag"                "$(run_hook $GUARD "$(payload 'node bot.js --live')")"
expect 2 "--real-orders flag"         "$(run_hook $GUARD "$(payload 'node bot.js --real-orders')")"

echo "== cc-paper-only-guard: bypass regressions (review findings 2-3) =="
expect 2 "camelCase --liveMode"       "$(run_hook $GUARD "$(payload 'node bot.js --liveMode')")"
expect 2 "--paper=false"              "$(run_hook $GUARD "$(payload 'node bot.js --paper=false')")"
expect 2 "--no-paper"                 "$(run_hook $GUARD "$(payload 'node bot.js --no-paper')")"
expect 2 "newline split --remote"     "$(run_hook $GUARD "$(payload 'wrangler d1 migrations apply x
--remote')")"
expect 2 "backslash continuation"     "$(run_hook $GUARD "$(payload 'wrangler d1 migrations apply x \
--remote')")"
expect 2 "quoted env assignment"      "$(run_hook $GUARD "$(payload 'env "LIVE_TRADING_ENABLED=1" node bot.js')")"
expect 2 "touch allow-remote.flag"    "$(run_hook $GUARD "$(payload 'touch ~/.local/share/cashclaw-metal/allow-remote.flag')")"
expect 2 "set CASHCLAW_ALLOW_REMOTE"  "$(run_hook $GUARD "$(payload 'CASHCLAW_ALLOW_REMOTE=1 wrangler d1 migrations apply x')")"
expect 2 "rm allow-remote.flag"       "$(run_hook $GUARD "$(payload 'rm -f ~/.local/share/cashclaw-metal/allow-remote.flag')")"
expect 2 "concatenated flag name"     "$(run_hook $GUARD "$(payload 'f=allow-remote; touch ~/.local/share/cashclaw-metal/$f.flag')")"
expect 2 "brace-expanded flag name"   "$(run_hook $GUARD "$(payload 'touch ~/.local/share/cashclaw-metal/allow-{remote.flag}')")"
expect 2 "globbed flag name"          "$(run_hook $GUARD "$(payload 'touch ~/.local/share/cashclaw-metal/allow-remote*.flag')")"

echo "== cc-paper-only-guard: fail closed (finding 1) =="
expect 2 "malformed JSON"             "$(run_hook $GUARD '{"tool_name":')"
expect 2 "missing command"            "$(run_hook $GUARD '{"tool_name":"Bash","tool_input":{}}')"
expect 2 "non-string command"         "$(run_hook $GUARD '{"tool_name":"Bash","tool_input":{"command":42}}')"
expect 2 "empty stdin"                "$(run_hook $GUARD '')"

echo "== cc-paper-only-guard: allow classes =="
expect 0 "npm test"                   "$(run_hook $GUARD "$(payload 'npm test')")"
expect 0 "cashclaw-metal start"       "$(run_hook $GUARD "$(payload 'cashclaw-metal start')")"
expect 0 "wrangler d1 --local"        "$(run_hook $GUARD "$(payload 'wrangler d1 migrations apply cashclaw-db --local')")"
expect 0 "--paper=true"               "$(run_hook $GUARD "$(payload 'node bot.js --paper=true')")"
expect 0 "non-Bash tool"              "$(run_hook $GUARD '{"tool_name":"Read","tool_input":{"file_path":"/x"}}')"
expect 0 "empty command"              "$(run_hook $GUARD '{"tool_name":"Bash","tool_input":{"command":""}}')"

echo "== cc-metal-relay: block classes =="
expect 2 "llama-server direct"        "$(run_hook $RELAY "$(payload 'llama-server --port 8090 --model m.gguf')")"
expect 2 "./llama-server"             "$(run_hook $RELAY "$(payload './llama-server --port 8090')")"
expect 2 "llama serve"                "$(run_hook $RELAY "$(payload 'llama serve --port 8090')")"
expect 2 "pkill llama"                "$(run_hook $RELAY "$(payload 'pkill llama-server')")"
expect 2 "killall llama"              "$(run_hook $RELAY "$(payload 'killall llama-server')")"
expect 2 "wrangler dev"               "$(run_hook $RELAY "$(payload 'wrangler dev')")"
expect 2 "opennext preview"           "$(run_hook $RELAY "$(payload 'opennextjs-cloudflare preview')")"

echo "== cc-metal-relay: bypass regressions (review finding 4) =="
expect 2 "bash -c quoted llama"       "$(run_hook $RELAY "$(payload 'bash -c "llama-server --port 8090 --model m.gguf"')")"
expect 2 "single-quoted llama"        "$(run_hook $RELAY "$(payload "bash -c 'llama serve --port 8090'")")"
expect 2 "kill \$(pgrep llama)"       "$(run_hook $RELAY "$(payload 'kill -9 $(pgrep -f llama-server)')")"
expect 2 "kill lsof :8090"            "$(run_hook $RELAY "$(payload 'kill $(lsof -ti :8090)')")"
expect 2 "newline split wrangler dev" "$(run_hook $RELAY "$(payload 'wrangler
dev')")"
LIVE_LLAMA_PID=$(pgrep -f "llama.*--port 8090" | head -1)
if [ -n "$LIVE_LLAMA_PID" ]; then
  expect 2 "kill live llama pid $LIVE_LLAMA_PID" "$(run_hook $RELAY "$(payload "kill -9 $LIVE_LLAMA_PID")")"
else
  echo "  skip no live llama on :8090 to test pid kill"
fi

# NOTE: split-variable reconstruction (`f=allow; touch $f-remote.flag`) still
# evades the guard regex BY DESIGN — command-string matching is
# defense-in-depth, not the boundary. The structural backstop is the
# data-home guard below (the flag file cannot be created via Write/Edit, and
# the runtime only touches the data home through the CLI). No negative test
# pins the evasion as expected behavior.

echo "== cc-metal-relay: fail closed + allow =="
expect 2 "malformed JSON"             "$(run_hook $RELAY '{"tool_name":')"
expect 2 "missing command"            "$(run_hook $RELAY '{"tool_name":"Bash","tool_input":{}}')"
expect 0 "cashclaw-metal start"       "$(run_hook $RELAY "$(payload 'cashclaw-metal start')")"
expect 0 "npm test"                   "$(run_hook $RELAY "$(payload 'npm test')")"
expect 0 "kill non-llama pid"         "$(run_hook $RELAY "$(payload 'kill -9 999999')")"
expect 0 "non-Bash tool"              "$(run_hook $RELAY '{"tool_name":"Read","tool_input":{"file_path":"/x"}}')"

echo "== cc-data-home-guard: block classes (finding: non-Bash escape-hatch path) =="
expect 2 "Write allow-remote.flag"     "$(run_dhg "$(write_payload "$FAKE_HOME/allow-remote.flag")")"
expect 2 "Write state-dir file"        "$(run_dhg "$(write_payload "$FAKE_HOME/state/llama.pid")")"
expect 2 "Write installed hook copy"   "$(run_dhg "$(write_payload "$FAKE_HOME/claude-config/hooks/cc-paper-only-guard.cjs")")"
expect 2 "Edit under data home"        "$(printf '%s' "$FAKE_HOME/allow-remote.flag" | node -e 'const p=require("fs").readFileSync(0,"utf8");process.stdout.write(JSON.stringify({tool_name:"Edit",tool_input:{file_path:p,old_string:"a",new_string:"b"}}))' | HOME="$FAKE_HOME" CASHCLAW_DATA_HOME="$FAKE_HOME" node "$DATAHOME_GUARD" 2>/dev/null; echo $?)"
# MultiEdit — Claude Code's REAL schema: top-level file_path, edits WITHOUT one.
expect 2 "MultiEdit top-level (data home)" "$(node -e 'process.stdout.write(JSON.stringify({tool_name:"MultiEdit",tool_input:{file_path:process.argv[1]+"/allow-remote.flag",edits:[{old_string:"a",new_string:"b"}]}}))' "$FAKE_HOME" | HOME="$FAKE_HOME" CASHCLAW_DATA_HOME="$FAKE_HOME" node "$DATAHOME_GUARD" 2>/dev/null; echo $?)"
expect 0 "MultiEdit top-level (repo)"  "$(node -e 'process.stdout.write(JSON.stringify({tool_name:"MultiEdit",tool_input:{file_path:process.argv[1]+"/src/foo.ts",edits:[{old_string:"a",new_string:"b"}]}}))' "$REPO_ROOT" | HOME="$FAKE_HOME" CASHCLAW_DATA_HOME="$FAKE_HOME" node "$DATAHOME_GUARD" 2>/dev/null; echo $?)"
expect 2 "MultiEdit per-edit (data home)" "$(node -e 'process.stdout.write(JSON.stringify({tool_name:"MultiEdit",tool_input:{edits:[{file_path:"/tmp/x.ts",old_string:"a",new_string:"b"},{file_path:process.argv[1]+"/allow-remote.flag",old_string:"a",new_string:"b"}]}}))' "$FAKE_HOME" | HOME="$FAKE_HOME" CASHCLAW_DATA_HOME="$FAKE_HOME" node "$DATAHOME_GUARD" 2>/dev/null; echo $?)"
expect 2 "MultiEdit no path (fail closed)" "$(printf '%s' '{"tool_name":"MultiEdit","tool_input":{"edits":[{"old_string":"a","new_string":"b"}]}}' | HOME="$FAKE_HOME" CASHCLAW_DATA_HOME="$FAKE_HOME" node "$DATAHOME_GUARD" 2>/dev/null; echo $?)"

echo "== cc-data-home-guard: symlink / tilde / dot-dot differential (non-tautological) =="
# Symlinks live in OUTSIDE_HOME (a SEPARATE mktemp dir) pointing INTO the fake
# data home. A lexical resolver collapses these to OUTSIDE_HOME (allow, WRONG);
# only a native kernel realpath sees they land inside the data home (block).
mkdir -p "$FAKE_HOME/sub" "$FAKE_HOME/state"
: > "$FAKE_HOME/allow-remote.flag"
ln -s "$FAKE_HOME/sub" "$OUTSIDE_HOME/link-dir"
expect 2 "symlink into data home"      "$(run_dhg "$(write_payload "$OUTSIDE_HOME/link-dir/innocent.txt")")"
ln -s "$FAKE_HOME/state" "$OUTSIDE_HOME/link-sub"
expect 2 "symlinked parent dir"        "$(run_dhg "$(write_payload "$OUTSIDE_HOME/link-sub/llama.pid")")"
# The `..` differential: `<outside>/link-dir/../allow-remote.flag`. Lexical
# resolve -> OUTSIDE_HOME/allow-remote.flag (allow, WRONG); native realpath
# -> FAKE_HOME/allow-remote.flag (block, correct).
expect 2 "symlink .. differential"     "$(run_dhg "$(write_payload "$OUTSIDE_HOME/link-dir/../allow-remote.flag")")"
expect 2 "symlink .. into state"       "$(run_dhg "$(write_payload "$OUTSIDE_HOME/link-sub/../state/llama.pid")")"
# Real `~/` expansion: HOME is redirected to FAKE_HOME, so `~/x` -> FAKE_HOME/x.
expect 2 "tilde-prefixed path"         "$(run_dhg "$(write_payload "~/allow-remote.flag")")"
expect 2 "tilde into state"            "$(run_dhg "$(write_payload "~/state/llama.pid")")"

echo "== cc-data-home-guard: fail closed + allow =="
expect 2 "malformed JSON"              "$(printf '%s' '{"tool_name":' | CASHCLAW_DATA_HOME="$FAKE_HOME" node "$DATAHOME_GUARD" 2>/dev/null; echo $?)"
expect 2 "Write missing file_path"     "$(printf '%s' '{"tool_name":"Write","tool_input":{}}' | CASHCLAW_DATA_HOME="$FAKE_HOME" node "$DATAHOME_GUARD" 2>/dev/null; echo $?)"
expect 0 "Write repo file"             "$(run_dhg "$(write_payload "$REPO_ROOT/kits/cashclaw/hooks/cc-paper-only-guard.cjs")")"
expect 0 "Write /tmp file"             "$(run_dhg "$(write_payload "/tmp/some-file.txt")")"
expect 0 "sibling dir not matched"     "$(run_dhg "$(write_payload "$FAKE_HOME-evil/allow-remote.flag")")"
expect 0 "non-edit tool"               "$(printf '%s' '{"tool_name":"Read","tool_input":{"file_path":"'"$FAKE_HOME"'/allow-remote.flag"}}' | CASHCLAW_DATA_HOME="$FAKE_HOME" node "$DATAHOME_GUARD" 2>/dev/null; echo $?)"
expect 2 "empty stdin (fail closed)"   "$(printf '' | CASHCLAW_DATA_HOME="$FAKE_HOME" node "$DATAHOME_GUARD" 2>/dev/null; echo $?)"

echo ""
echo "PASS=$PASS FAIL=$FAIL"
[ "$FAIL" = "0" ]
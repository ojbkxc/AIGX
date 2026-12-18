#!/usr/bin/env bash
# Use the exact standalone worker plus two disposable child-exit fixtures.
set -euo pipefail
stage="$1"
image="$2"
(cd "$stage"; sha256sum --strict --check codearts-relay.sha256)
id=""
cleanup() {
  if [[ -n "$id" ]]; then timeout 10s docker rm --force "$id" >/dev/null || true; fi
}
trap cleanup EXIT
cat > "$stage/relay-child-failed" <<'CHILD'
#!/bin/sh
set -eu
cat >/dev/null
cat /fixture-reply
exit 23
CHILD
cat > "$stage/relay-child-hangs" <<'CHILD'
#!/bin/sh
set -eu
cat >/dev/null
cat /fixture-reply
exec sleep 15
CHILD
chmod 0555 "$stage/relay-child-failed" "$stage/relay-child-hangs"
chmod 0444 "$stage/valid.out"

run_case() {
  local mode="$1" worker="$2" expected="$3" status started
  local -a source_mount=()
  if [[ "$mode" == positive ]]; then
    source_mount+=(--mount "type=bind,source=$stage/verified-codearts.wasm,target=/verified-codearts.wasm,readonly")
  else
    source_mount+=(--mount "type=bind,source=$stage/valid.out,target=/fixture-reply,readonly")
  fi
  id="$(docker create --interactive --platform linux/amd64 --pull never --network none --ipc none \
    --cgroupns private --read-only --user 65534:65534 --cap-drop ALL \
    --security-opt no-new-privileges=true --pids-limit 64 --cpus 1 \
    --memory 384m --memory-swap 384m --no-healthcheck \
    --env HOME=/nonexistent --env AIGX_CODEARTS_RELAY_FIXTURE_OCI=1 \
    --mount "type=bind,source=$stage/codearts-relay,target=/codearts-relay,readonly" \
    --mount "type=bind,source=$stage/$worker,target=/codearts-worker,readonly" \
    "${source_mount[@]}" --entrypoint /codearts-relay "$image")"
  docker inspect "$id" | python3 -c '
import json,sys
[d]=json.load(sys.stdin)
h,c=d["HostConfig"],d["Config"]
assert c["User"]=="65534:65534" and c["Entrypoint"]==["/codearts-relay"]
assert not c["Cmd"] and c["OpenStdin"] and not c["Tty"]
assert h["NetworkMode"]==h["IpcMode"]=="none" and h["CgroupnsMode"]=="private"
assert h["ReadonlyRootfs"] and not h["Privileged"] and not h["PortBindings"] and not h.get("Tmpfs")
assert h["CapDrop"]==["ALL"] and not h["CapAdd"]
assert set(h["SecurityOpt"])=={"no-new-privileges=true"}
assert h["PidsLimit"]==64 and h["NanoCpus"]==10**9
assert h["Memory"]==h["MemorySwap"]==384*1024**2
stage,worker,mode=sys.argv[1:]
expected={"/codearts-relay":stage+"/codearts-relay","/codearts-worker":stage+"/"+worker}
if mode=="positive":
    expected["/verified-codearts.wasm"]=stage+"/verified-codearts.wasm"
else:
    expected["/fixture-reply"]=stage+"/valid.out"
assert len(d["Mounts"])==len(expected)
assert {m["Destination"]:m["Source"] for m in d["Mounts"]}==expected
assert all(m["Type"]=="bind" and not m["RW"] for m in d["Mounts"])
' "$stage" "$worker" "$mode"
  started=$(date +%s%3N)
  if (ulimit -f 4; timeout --kill-after=2s 20s docker start --attach --interactive "$id") \
      <"$stage/worker-request.bin" >"$stage/relay-$mode.out" 2>"$stage/relay-$mode.err"; then
    status=0
  else
    status="$?"
  fi
  printf 'CodeArts relay case=%s wall_ms=%s exit=%s\n' "$mode" "$(( $(date +%s%3N) - started ))" "$status"
  if [[ "$status" != "$expected" ]]; then
    cat "$stage/relay-$mode.err" >&2
    exit 1
  fi
  test "$(docker inspect --format '{{.State.Status}} {{.State.ExitCode}}' "$id")" = "exited $expected"
  cleanup
  id=""
}
run_case positive codearts-worker 0
run_case nonzero relay-child-failed 1
run_case timeout relay-child-hangs 1
cmp "$stage/relay-positive.out" "$stage/valid.out"
test ! -s "$stage/relay-positive.err"
for mode in nonzero timeout; do
  test ! -s "$stage/relay-$mode.out"
  grep -Fx 'CodeArts relay fixture failed' "$stage/relay-$mode.err"
done
printf '%s\n' 'pinned-codearts-relay-withholds-results-until-successful-child-exit-verified'

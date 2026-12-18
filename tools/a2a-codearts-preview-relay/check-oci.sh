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

comparison_cpu=""
run_case() {
  local mode="$1" worker="$2" expected="$3" status positive=false cpu=""
  local -a source_mount=() placement=()
  case "$mode" in
    positive) positive=true ;;
    cold-dev-[12]|cold-opt-[12])
      positive=true
      [[ "$comparison_cpu" =~ ^[0-9]+$ ]]
      cpu="$comparison_cpu"
      placement+=(--cpuset-cpus "$cpu") ;;
    nonzero|timeout) ;;
    *) return 1 ;;
  esac
  if [[ "$positive" == true ]]; then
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
    "${source_mount[@]}" "${placement[@]}" --entrypoint /codearts-relay "$image")"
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
stage,worker,positive,cpu=sys.argv[1:]
assert h.get("CpusetCpus", "")==cpu
expected={"/codearts-relay":stage+"/codearts-relay","/codearts-worker":stage+"/"+worker}
if positive=="true":
    expected["/verified-codearts.wasm"]=stage+"/verified-codearts.wasm"
else:
    expected["/fixture-reply"]=stage+"/valid.out"
assert len(d["Mounts"])==len(expected)
assert {m["Destination"]:m["Source"] for m in d["Mounts"]}==expected
assert all(m["Type"]=="bind" and not m["RW"] for m in d["Mounts"])
' "$stage" "$worker" "$positive" "$cpu"
  local measurement wall_ms
  measurement=$( (ulimit -f 4; python3 - "$id" "$stage/worker-request.bin" "$stage/relay-$mode.out" "$stage/relay-$mode.err" <<'TIME_PY'
import subprocess,sys,time
cid,request,out,err=sys.argv[1:]
with open(request,'rb') as rx, open(out,'wb') as tx, open(err,'wb') as stderr:
    start=time.monotonic_ns()
    p=subprocess.run(['timeout','--kill-after=2s','20s','docker','start','--attach','--interactive',cid],
                     stdin=rx,stdout=tx,stderr=stderr,check=False)
    finish=time.monotonic_ns()
print(p.returncode,(finish-start)//1_000_000)
TIME_PY
  ) )
  read -r status wall_ms <<< "$measurement"
  printf 'CodeArts relay case=%s wall_ms=%s exit=%s\n' "$mode" "$wall_ms" "$status"
  printf '%s\n' "$wall_ms" > "$stage/relay-$mode.wall"
  if [[ "$status" != "$expected" ]]; then
    if [[ "$mode" != cold-* ]]; then cat "$stage/relay-$mode.err" >&2; fi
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

if [[ "${AIGX_COMPARE_CODEARTS_COLD:-false}" == true ]]; then
  comparison_cpu=$(python3 -c 'import os; print(min(os.sched_getaffinity(0)))')
  if cmp -s "$stage/codearts-worker" "$stage/codearts-worker-opt"; then
    printf '%s\n' 'CodeArts cold comparison refused identical worker binaries' >&2
    exit 1
  fi
  run_case cold-dev-1 codearts-worker 0
  run_case cold-opt-1 codearts-worker-opt 0
  run_case cold-opt-2 codearts-worker-opt 0
  run_case cold-dev-2 codearts-worker 0
  for mode in cold-dev-1 cold-opt-1 cold-opt-2 cold-dev-2; do
    cmp -s "$stage/relay-$mode.out" "$stage/valid.out"
    test ! -s "$stage/relay-$mode.err"
  done
  python3 - "$stage" <<'PY'
from pathlib import Path
import json,sys
stage=Path(sys.argv[1])
order=["cold-dev-1","cold-opt-1","cold-opt-2","cold-dev-2"]
times=[int((stage/f"relay-{m}.wall").read_text()) for m in order]
assert all(t>0 for t in times)
print("codearts-cold-build-abba " + json.dumps({
    "order":order,
    "wall_ms":times,
    "dev_minus_opt_ms":[times[0]-times[1],times[3]-times[2]],
    "scope":"fresh_container_attach_with_same_cpu_pin_and_fresh_worker_process_not_exclusive_host"
}, sort_keys=True))
PY
fi

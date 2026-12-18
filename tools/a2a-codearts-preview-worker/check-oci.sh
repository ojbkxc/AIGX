#!/usr/bin/env bash
# Run one fixed native worker per case; only trusted host verifies exit and frames.
set -euo pipefail
stage="$1"
image="$2"
(cd "$stage"; sha256sum --check --strict codearts-worker.sha256)
id=""
cleanup() {
  if [[ -n "$id" ]]; then timeout 10s docker rm --force "$id" >/dev/null || true; fi
}
trap cleanup EXIT
python3 - "$stage" <<'PY'
import json,secrets,sys
from pathlib import Path
stage=Path(sys.argv[1])
nonce=secrets.token_hex(16)
request=json.dumps({"v":1,"nonce":nonce},separators=(",",":")).encode()
frame=len(request).to_bytes(4,"big")+request
(stage/"worker-request.bin").write_bytes(frame)
(stage/"worker-extra-frame.bin").write_bytes(frame+frame)
tampered=bytearray((stage/"verified-codearts.wasm").read_bytes())
assert len(tampered)==606258
tampered[-1] ^= 1
(stage/"worker-tampered.wasm").write_bytes(tampered)
(stage/"worker-tampered.wasm").chmod(0o444)
PY
run_case() {
  local case_name="$1" input="$2" module="$3" expected="$4" observed
  local -a module_mount=()
  if [[ -n "$module" ]]; then
    module_mount+=(--mount "type=bind,source=$stage/$module,target=/verified-codearts.wasm,readonly")
  fi
  id="$(docker create --interactive --platform linux/amd64 --pull never --network none --ipc none \
    --cgroupns private --read-only --user 65534:65534 --cap-drop ALL \
    --security-opt no-new-privileges=true --pids-limit 64 --cpus 1 \
    --memory 384m --memory-swap 384m --no-healthcheck \
    --env HOME=/nonexistent --env AIGX_PINNED_DISCOVERY_OCI=1 \
    --mount "type=bind,source=$stage/codearts-worker,target=/codearts-worker,readonly" \
    "${module_mount[@]}" --entrypoint /codearts-worker "$image")"
  docker inspect "$id" | python3 -c '
import json,sys
[d]=json.load(sys.stdin)
h,c=d["HostConfig"],d["Config"]
assert c["User"]=="65534:65534" and c["Entrypoint"]==["/codearts-worker"]
assert not c["Cmd"] and c["OpenStdin"] and not c["Tty"]
assert h["NetworkMode"]==h["IpcMode"]=="none" and h["CgroupnsMode"]=="private"
assert h["ReadonlyRootfs"] and not h["Privileged"] and not h["PortBindings"] and not h.get("Tmpfs")
assert h["CapDrop"]==["ALL"] and not h["CapAdd"]
assert set(h["SecurityOpt"])=={"no-new-privileges=true"}
assert h["PidsLimit"]==64 and h["NanoCpus"]==10**9
assert h["Memory"]==h["MemorySwap"]==384*1024**2
stage,module=sys.argv[1:]
expected={"/codearts-worker":stage+"/codearts-worker"}
if module:
    expected["/verified-codearts.wasm"]=stage+"/"+module
assert len(d["Mounts"])==len(expected)
assert {m["Destination"]:m["Source"] for m in d["Mounts"]}==expected
assert all(m["Type"]=="bind" and not m["RW"] for m in d["Mounts"])
' "$stage" "$module"
  if (ulimit -f 4; timeout --kill-after=2s 15s docker start --attach --interactive "$id") \
      <"$stage/$input" >"$stage/$case_name.out" 2>"$stage/$case_name.err"; then
    observed=0
  else
    observed="$?"
  fi
  test "$observed" = "$expected"
  test "$(docker inspect --format '{{.State.Status}} {{.State.ExitCode}}' "$id")" = "exited $expected"
  cleanup
  id=""
}
run_case valid worker-request.bin verified-codearts.wasm 0
run_case extra worker-extra-frame.bin "" 1
run_case tampered worker-request.bin worker-tampered.wasm 1
python3 - "$stage" <<'PY'
import json,sys
from pathlib import Path
stage=Path(sys.argv[1])
request=json.loads((stage/"worker-request.bin").read_bytes()[4:])
with (stage/"valid.out").open("rb") as stream:
    frame=stream.read(1029)
assert 4 < len(frame) <= 1028 and int.from_bytes(frame[:4],"big")==len(frame)-4
def unique(pairs):
    d=dict(pairs)
    assert len(d)==len(pairs)
    return d
reply=json.loads(frame[4:],object_pairs_hook=unique)
assert set(reply)=={"v","nonce","provider","label","advertised_capabilities"}
assert type(reply["v"]) is int and reply["v"]==1 and reply["nonce"]==request["nonce"]
assert reply["provider"]=="codearts"
assert isinstance(reply["label"],str) and reply["label"].strip() and len(reply["label"].encode())<=256
assert type(reply["advertised_capabilities"]) is int and 0<=reply["advertised_capabilities"]<=128
assert not (stage/"valid.err").read_bytes()
for name,error in (("extra",b"request refused"),("tampered",b"pinned module unavailable")):
    assert not (stage/(name+".out")).read_bytes()
    assert (stage/(name+".err")).read_bytes() == b"CodeArts offline worker: "+error+b"\n"
print("pinned-codearts-offline-worker-framed-exit-and-negative-cases-verified")
PY

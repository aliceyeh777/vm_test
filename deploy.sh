#!/bin/bash
set -e

VPS="root@147.182.172.24"
REMOTE_DIR="/opt/mock-jihan"

# Settings kept only in memory are lost on restart: faults, OTA download
# throttle and URL shape. Save them before the restart and put them back after.
# (OTA arm state is in the database and survives. One-shot confirm rejects
# and automated test sessions are not restored.)
echo "==> VPS: save in-memory settings ..."
ssh "$VPS" 'curl -sf localhost:3000/ctrl/fault/detail > /tmp/mock-jihan-fault.json 2>/dev/null \
  || curl -sf localhost:3000/ctrl/fault > /tmp/mock-jihan-fault.json; \
  curl -sf localhost:3000/ctrl/ota/status > /tmp/mock-jihan-ota.json; \
  curl -sf localhost:3000/ctrl/test/sessions -H "X-Test-Token: $(grep ^CTRL_TEST_TOKEN= '"$REMOTE_DIR"'/.env | cut -d= -f2-)" > /tmp/mock-jihan-tests.json 2>/dev/null || true; \
  echo "faults: $(cat /tmp/mock-jihan-fault.json)"; \
  python3 -c "import json;d=json.load(open(\"/tmp/mock-jihan-ota.json\"));print(\"throttle:\",d.get(\"throttle_bytes_per_sec\"),\" url_shape:\",d.get(\"url_shape\"))"; \
  python3 -c "import json;d=json.load(open(\"/tmp/mock-jihan-tests.json\"));s=d.get(\"sessions\",[]);print(\"WARNING: automated test sessions will be ended:\",[x[\"terminal_id\"]+\"/\"+x[\"owner\"] for x in s]) if s else None" 2>/dev/null || true'

echo "==> git push to GitHub ..."
git push

echo "==> VPS: git pull + pm2 restart ..."
ssh "$VPS" "cd $REMOTE_DIR && git pull && pm2 restart mock-jihan"

echo "==> VPS: restore in-memory settings ..."
ssh "$VPS" 'for i in 1 2 3 4 5 6 7 8 9 10; do curl -sf localhost:3000/ctrl/version >/dev/null && break; sleep 1; done; python3 - <<"EOF"
import json, urllib.request
def post(path, body):
    req = urllib.request.Request("http://localhost:3000" + path, data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"}, method="POST")
    urllib.request.urlopen(req, timeout=5).read()
faults = json.load(open("/tmp/mock-jihan-fault.json"))
for route, f in faults.items():
    if not f:
        continue
    mode, imei = (f.get("mode"), f.get("imei")) if isinstance(f, dict) else (f, None)
    post("/ctrl/fault", {"route": route, "mode": mode, "imei": imei})
    print("restored fault", route, mode, imei or "all")
ota = json.load(open("/tmp/mock-jihan-ota.json"))
if ota.get("throttle_bytes_per_sec"):
    post("/ctrl/ota/throttle", {"bytes_per_sec": ota["throttle_bytes_per_sec"]})
    print("restored throttle", ota["throttle_bytes_per_sec"])
shape = ota.get("url_shape") or {}
if shape.get("host") or shape.get("length"):
    post("/ctrl/ota/url", shape)
    print("restored url_shape", shape)
EOF
curl -s localhost:3000/ctrl/version; echo'

echo "==> Deploy done!"

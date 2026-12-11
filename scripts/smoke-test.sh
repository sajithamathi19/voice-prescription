#!/usr/bin/env bash
# End-to-end smoke test through the public API gateway.
# Usage: scripts/smoke-test.sh <api-base-url> <doctor-access-code> [audio-file]
# Creates a throwaway doctor and patient, then walks the full flow: voice -> text -> draft -> save -> PDF.
set -euo pipefail
API="${1:?api base url}"; CODE="${2:?doctor access code}"; AUDIO="${3:-}"
RUN="smoke$(date +%s)"
PASS=0; FAIL=0
j() { python3 -c "import sys,json; d=json.load(sys.stdin); print(eval(sys.argv[1], {'d': d}))" "$1"; }
check() { if [ "$2" = "$3" ]; then PASS=$((PASS+1)); echo "  ok   $1"; else FAIL=$((FAIL+1)); echo "  FAIL $1 (expected $3, got $2)"; fi; }
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

echo "Gateway: $API"
check "health" "$(code "$API/health")" 200

curl -s -XPOST "$API/auth/register" -H 'content-type: application/json' \
  -d "{\"name\":\"Dr. Smoke\",\"email\":\"$RUN-dr@example.com\",\"password\":\"smoke-pass-123\",\"role\":\"doctor\",\"accessCode\":\"$CODE\"}" >/dev/null
DR=$(curl -s -XPOST "$API/auth/login" -H 'content-type: application/json' \
  -d "{\"email\":\"$RUN-dr@example.com\",\"password\":\"smoke-pass-123\"}" | j "d['token']")
H="Authorization: Bearer $DR"
check "doctor login" "$([ -n "$DR" ] && echo yes)" yes

NEWP=$(curl -s -XPOST "$API/patients" -H "$H" -H 'content-type: application/json' \
  -d "{\"name\":\"Smoke Patient\",\"email\":\"$RUN-pt@example.com\",\"age\":40,\"gender\":\"Female\",\"blood_type\":\"O+\",\"phone\":\"555-0100\"}")
PID=$(echo "$NEWP" | j "d['patient']['id']"); TEMP=$(echo "$NEWP" | j "d['tempPassword']")
check "add patient (phone column)" "$([ -n "$PID" ] && echo yes)" yes
check "record vitals" "$(code -XPOST "$API/patients/$PID/vitals" -H "$H" -H 'content-type: application/json' -d '{"blood_pressure":"130/85","heart_rate":"78"}')" 200
check "message patient" "$(code -XPOST "$API/messages" -H "$H" -H 'content-type: application/json' -d "{\"patientId\":$PID,\"message\":\"Take rest\"}")" 200

TEXT="Patient has fever and sore throat for three days. Allergic to penicillin. Prescribe amoxicillin 500 mg three times daily for 7 days and paracetamol 650 mg as needed. Follow up in one week."
if [ -n "$AUDIO" ]; then
  T=$(curl -s -XPOST "$API/transcribe" -H "$H" -F "audio=@$AUDIO")
  TEXT=$(echo "$T" | j "d['text']")
  echo "  whisper: $TEXT  ($(echo "$T" | j "d['latency_ms']") ms)"
  check "voice to text" "$([ ${#TEXT} -gt 20 ] && echo yes)" yes
fi
DRAFT=$(curl -s -XPOST "$API/extract" -H "$H" -H 'content-type: application/json' -d "$(python3 -c 'import json,sys; print(json.dumps({"text": sys.argv[1]}))' "$TEXT")")
echo "  medicines: $(echo "$DRAFT" | j "[m['standard_name']+' '+m['dose'] for m in d['medicines']]")"
echo "  warnings:  $(echo "$DRAFT" | j "d['warnings']")  extract $(echo "$DRAFT" | j "d['latency_ms']") ms"
check "draft has medicines" "$(echo "$DRAFT" | j "len(d['medicines']) >= 1")" True

mkbody() { echo "$DRAFT" | PID=$PID CONF=$1 python3 -c "import sys,json,os; d=json.load(sys.stdin); print(json.dumps({'patientId': int(os.environ['PID']), 'medicine': d['medicine'], 'medicines': d['medicines'], 'frequency': d['frequency'], 'duration': d['duration'], 'diagnosis': d['diagnosis'], 'allergies': ', '.join(d['allergies']), 'followUp': d['follow_up'], 'symptoms': ', '.join(d['symptoms']), 'originalText': d['original_text'], 'confirmed': os.environ['CONF'] == '1'}))"; }
check "unconfirmed draft is refused" "$(code -XPOST "$API/prescription" -H "$H" -H 'content-type: application/json' -d "$(mkbody 0)")" 400
RXID=$(curl -s -XPOST "$API/prescription" -H "$H" -H 'content-type: application/json' -d "$(mkbody 1)" | j "d['id']")
check "confirmed draft is saved" "$([ -n "$RXID" ] && echo yes)" yes
check "doctor history lists it" "$(curl -s "$API/history" -H "$H" | j "any(r['id']==$RXID for r in d)")" True

PT=$(curl -s -XPOST "$API/auth/login" -H 'content-type: application/json' -d "{\"email\":\"$RUN-pt@example.com\",\"password\":\"$TEMP\"}" | j "d['token']")
PH="Authorization: Bearer $PT"
check "patient sees own prescription" "$(curl -s "$API/patients/$PID/prescriptions" -H "$PH" | j "d[0]['id']")" "$RXID"
check "patient sees own vitals" "$(curl -s "$API/patients/$PID/vitals" -H "$PH" | j "d[0]['blood_pressure']")" "130/85"
check "patient blocked from other patient" "$(code "$API/patients/$((PID+1))/vitals" -H "$PH")" 403
check "patient blocked from doctor history" "$(code "$API/history" -H "$PH")" 403
check "patient blocked from AI routes" "$(code -XPOST "$API/extract" -H "$PH" -H 'content-type: application/json' -d '{"text":"x"}')" 403
curl -s "$API/prescriptions/$RXID/pdf" -H "$PH" -o /tmp/smoke-rx.pdf
check "patient downloads PDF" "$(head -c 4 /tmp/smoke-rx.pdf)" "%PDF"
check "no token is rejected" "$(code "$API/patients/$PID")" 401

echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]

#!/usr/bin/env bash
# Enter traveller details for bookings, from your own terminal. Values go straight to
# /var/lib/mormo/secrets/traveller.json on the host ($MORMO_HOST) (mode 600) and are read only by Mormo's
# booking code; the model sees which fields are filled, never the values.
#   scripts/set-traveller.sh          (run in Terminal/iTerm, not through a chat)
set -euo pipefail
HOST=${MORMO_HOST:?set MORMO_HOST to the ssh host Mormo runs on}
[ -t 0 ] || { echo "Run this in a real terminal (it prompts)."; exit 1; }

ask() { local v; read -r -p "$1: " v; printf '%s' "$v"; }
asks() { local v; read -r -s -p "$1 (hidden): " v; echo >&2; printf '%s' "$v"; }

echo "Traveller details exactly as on your passport/ID. Leave optional fields blank."
export T_TITLE=$(ask "Title (mr/ms/mrs/miss/dr)")
export T_GIVEN=$(ask "Given name(s)")
export T_FAMILY=$(ask "Family name")
export T_BORN=$(ask "Date of birth (YYYY-MM-DD)")
export T_GENDER=$(ask "Gender for airlines (m/f)")
export T_EMAIL=$(ask "Email for bookings")
export T_PHONE=$(ask "Phone (E.164, e.g. +18025551234)")
export T_PP_NUM=$(asks "Passport number (optional)")
if [ -n "$T_PP_NUM" ]; then
  export T_PP_COUNTRY=$(ask "Passport issuing country (2 letters, e.g. US)")
  export T_PP_EXP=$(ask "Passport expiry (YYYY-MM-DD)")
fi
export T_KTN=$(asks "Known Traveler / TSA PreCheck number (optional)")
export T_LOYALTY=$(ask "Loyalty programs, as AIRLINE:NUMBER, comma separated (optional, e.g. B6:123,AA:456)")
export T_SEAT=$(ask "Seat preference (window/aisle/none)")

python3 - <<'PY' | ssh "$HOST" 'sudo -u mormo sh -c "umask 077; cat > /var/lib/mormo/secrets/traveller.json.new && mv /var/lib/mormo/secrets/traveller.json.new /var/lib/mormo/secrets/traveller.json"'
import json, os
e = os.environ.get
t = {
    "id": "me", "title": e("T_TITLE", "").lower(), "given_name": e("T_GIVEN", ""), "family_name": e("T_FAMILY", ""),
    "born_on": e("T_BORN", ""), "gender": e("T_GENDER", "").lower(), "email": e("T_EMAIL", ""), "phone_number": e("T_PHONE", "").replace(" ", ""),
    "loyalty": [{"airline_iata": p.split(":")[0].strip().upper(), "account_number": p.split(":", 1)[1].strip()} for p in e("T_LOYALTY", "").split(",") if ":" in p],
    "preferences": {"seat": (e("T_SEAT") or "none").lower(), "notes": ""},
}
if e("T_PP_NUM"):
    t["passport"] = {"number": e("T_PP_NUM"), "issuing_country": e("T_PP_COUNTRY", "").upper(), "expires_on": e("T_PP_EXP", "")}
if e("T_KTN"):
    t["known_traveler_number"] = e("T_KTN")
print(json.dumps({"travellers": [t]}))
PY
echo "Saved. Checking it the way Mormo will:"
ssh "$HOST" 'cd /opt/mormo && sudo -u mormo env MORMO_HOME=/var/lib/mormo NODE_NO_WARNINGS=1 /opt/node/bin/node --input-type=module -e "
import { loadConfig } from \"./dist/config.js\"; import { profileSummary } from \"./dist/travel/profile.js\";
console.log(JSON.stringify(profileSummary(loadConfig()), null, 2));"'

# VETSCAN 360 — Installation Guide

Everything to install, in order, on **your Windows laptop**. Total download ≈ 700 MB, mostly the ESP32 core.

---

## Arduino IDE + ESP32 board package (TONIGHT — the day-eater)

1. Download **Arduino IDE 2.x** → https://www.arduino.cc/en/software
   → *Windows 10 and newer, 64 bits* (the `.msi` installer).
2. Install it. Launch once, close the welcome tip.
3. **File → Preferences** → paste into *Additional Boards Manager URLs*:
   ```
   https://espressif.github.io/arduino-esp32/package_esp32_index.json
   ```
   → **OK**
4. **Tools → Board → Boards Manager…** → search `esp32` → install
   **"esp32 by Espressif Systems"** (large — a few hundred MB, leave it running).
5. **Sketch → Include Library → Manage Libraries** → install these four:
   | Library | Author |
   |---|---|
   | `OneWire` | Paul Stoffregen |
   | `DallasTemperature` | Miles Burton |
   | `Adafruit SSD1306` | Adafruit |
   | `Adafruit GFX Library` | Adafruit |
   *(Adafruit BusIO installs itself as a dependency — accept it.)*

**Done when:** *Tools → Board* shows `ESP32 Dev Module`.

## Verify the toolchain with Blink (5 minutes)

1. **File → Examples → 01.Basics → Blink** → open it.
2. **Tools → Board → ESP32 Dev Module**, **Tools → Port** → pick the COM port.
   - No COM port showing? → you got a **charge-only cable**. Use a **USB *data* cable**.
   - Port appears but upload fails → install the board's chip driver:
     **CP210x** (Silicon Labs) or **CH340** — whichever chip your board has
     (Google *"your board name + driver"*; both are free downloads).
3. **Verify → Upload**. The onboard LED blinks.
4. **Tools → Serial Monitor → 115200 baud** → no errors.

**If Blink fails, stop. Nothing else in this guide matters until it works.**


---

## Hardware shopping list (Fri 27 morning)

| # | Item | Estimate |
|---|---|---|
| 1 | ESP32 dev board (WROOM-32) | ₹400 |
| 2 | DS18B20 waterproof temp sensor | ₹150 |
| 3 | 0.96" OLED display (SSD1306, I²C) | ₹150 |
| 4 | MAX30102 pulse/SpO₂ module | ₹350 |
| 5 | Buzzer (passive) | ₹30 |
| 6 | ESP32-CAM (OV2640) | ₹500 |
| 7 | Breadboard (400 pin) | ₹60 |
| 8 | Jumper wires M-F, M-M (10+10) | ₹80 |
| 9 | **USB cable with DATA pins** | ₹100 |
| 10 | 5V ≥2A power adapter (micro-USB/USB-C) | ₹150 |

---

## 3. Connect the collar to Supabase

The collar writes its readings to Supabase (the free plan is 500 MB and has no
per-day write cap, so a 15-second push — 5,760 rows a day — costs nothing).
Pets, reports and accounts stay in Firebase; only the readings moved.

### 3.1 Create the project

1. https://supabase.com → **Start your project** → sign in (GitHub is fine).
2. **New project** → name `vetscan360`, pick the region closest to you
   (Mumbai for India), let Supabase generate the database password, plan **Free**.
   The password is never used by this app — the keys below are.

### 3.2 Create the table

1. Left sidebar → **SQL Editor** → **New query**.
2. Open [`supabase/schema.sql`](supabase/schema.sql), paste the whole file, **Run**.
3. It should say *Success. No rows returned*. **Table Editor** now lists `readings`,
   `pets`, `reports`, `applications` and `admins` — the four app tables are
   explained in §4, and the same file creates them all.

That script is the security model: the public **publishable** key may **insert**
a reading and nothing else, the table itself refuses anything outside 20–50 °C,
and there is no select policy, so the key cannot read the feed back even if it
leaks.
It also adds two calculated columns, `device_key` and `pet_key` (the device id
upper-cased and trimmed, the pet id trimmed). Those are what the website's
scoped read matches on, which is why the device id in the app and in the sketch
do not have to be typed in the same case. If you ran an older copy of the file,
paste the whole thing again — it is safe to re-run.

### 3.3 Fill in the collar

**Settings → API Keys** → copy two values into the sketch:

| Supabase | Sketch |
|---|---|
| Project URL | `SUPABASE_URL` |
| **Publishable** key (`sb_publishable_…`) | `SUPABASE_PUBLISHABLE_KEY` |

That is the whole answer to "which key goes on the collar": the **publishable**
one. The dashboard may also list a legacy **`anon`** key (a long `eyJ…` JWT) — it
is the same low-privilege role and still works, but Supabase retires it in early
2027, so prefer the publishable key.

**Never** flash the **secret** key (`sb_secret_…`) or the legacy `service_role`
key onto the collar. That key skips every rule in `schema.sql` — a pet's whole
history, every account's data, all of it — and anything written into an ESP32
sketch can be read back out of the chip.

The sketch sends the key on the `apikey` header **only**, which is what Supabase
documents for these keys. Do not add `Authorization: Bearer <key>`: publishable
and secret keys are not JWTs, so that header makes the request fail with
`401 Invalid JWT`.

Then set `WIFI_SSID`, `WIFI_PASS`, and `DEVICE_ID` — the device id must match
the *Collar / device ID* on the animal's record in the app (case does not
matter). Flash, open **Serial Monitor → 115200**.

**Done when:** you see `POST 201 -> WiFi OK` every 15 seconds, and a new row
appears in **Table Editor → readings**.

| Serial line | Cause |
|---|---|
| `POST 401 -> …` | key wrong or truncated, or the secret key was used instead of the publishable one — recopy it |
| `POST 401 -> …` `Invalid JWT` | the key was also sent as a bearer token; the sketch must send it on `apikey` only |
| `POST 404 -> …` | `SUPABASE_URL` wrong, or §3.2 was never run |
| `POST 400 -> …` | a value the table refuses — check `DEVICE_ID` and the temperature |
| nothing at all | Wi-Fi failed: the OLED says `offline (local only)` |

### 3.4 Let the website read the feed

The browser holds no database key. It calls `/api/readings`, which checks the
signed-in account's Firebase token on the server and then queries with the
service role. In **Vercel → your project → Settings → Environment Variables**
add three variables, then redeploy:

| Variable | Where it comes from |
|---|---|
| `SUPABASE_URL` | same Project URL as above |
| `SUPABASE_SERVICE_ROLE_KEY` | **Secret** key (`sb_secret_…`), or the legacy `service_role` JWT |
| `FIREBASE_WEB_API_KEY` | Firebase → Project settings → General → Web API key (already public in `js/config.js`) |

Yes — the Vercel variables are the right home for the secret key, and the only
right home. Vercel keeps the value out of the repository, exposes it only to
your deployments as `process.env`, and you set it once per environment. Tick
**Production** (and **Preview** too if you use preview builds), then redeploy —
an edited variable does not reach a deployment that is already built.

The variable is still called `SUPABASE_SERVICE_ROLE_KEY` because that is what
Supabase called the key when this was written. Put the new **secret** key in it
and nothing changes; the legacy `service_role` JWT also still works.

`README.md` is not required reading for this — but never put
`SUPABASE_SERVICE_ROLE_KEY` in `js/config.js`, the firmware, or a commit.

**Done when:** signed in, an animal whose *Collar / device ID* matches
`DEVICE_ID` shows its reading when you press **Use Live Reading from Device**.
Signed out, the feed is refused — that is correct, readings need an account.

### 3.5 Prove it by hand before you trust it

Three checks, about a minute each. They catch three different mistakes: a wrong
key, a security rule that never ran, and a table that cannot serve the query.
In **Settings → API Keys** copy the **Project URL** and the **publishable** key,
and paste them over `<project>` and `<anon>` below (the placeholder keeps its
short name; the legacy `anon` JWT works in the same place). Commands are for
PowerShell, the default Windows terminal.

**a. The collar's write, with the publishable key.** This is the exact request
the ESP32 makes. Expect `HTTP/1.1 201 Created` and an empty body.

```powershell
Set-Content -Path body.json -Value '{"temp":38.6,"species":"cow","device_id":"CAN360-01"}' -Encoding ascii
curl.exe -i -X POST "https://<project>.supabase.co/rest/v1/readings" -H "apikey: <anon>" -H "Content-Type: application/json" --data-binary "@body.json"
```

| What you see | What it means |
|---|---|
| `201 Created` | pass — the collar will be able to write |
| `401` `No API key found in request` | the `apikey` header is missing or was pasted with a quote/newline around it |
| `401` `Invalid API key` | the key is truncated or belongs to another project — recopy the **publishable** key |
| `401` `Invalid JWT` | the key was pasted into `Authorization` as well as `apikey`; these keys go on `apikey` only |
| `404` `relation "public.readings" does not exist` | §3.2 was never run, or was run in a different project |
| `400` `violates check constraint "readings_temp_range"` | the body's temperature is outside 20–50 °C — that guard working, not a fault |
| `400` `null value in column "device_id"` | the JSON arrived mangled; redo the `Set-Content` line without editing the quotes |
| `401`/`403` `permission denied for table readings` on an **insert** | the `grant insert` line is missing — run the whole of §3.2 again |

Do the same once with `device_id` set to the collar id you actually typed in the
sketch (for example `can360-01`, lower case). It must also be `201`: the key
columns normalise the case, so a lower-case sketch still matches the animal's
record.

**b. The read that must be refused.** The publishable key may not read the feed
back.

```powershell
curl.exe -i "https://<project>.supabase.co/rest/v1/readings?select=temp,device_id&limit=5" -H "apikey: <anon>"
```

| What you see | What it means |
|---|---|
| `401` `permission denied for table readings` | pass — the key cannot read |
| `200` with `[]` | pass, on some PostgREST versions: the table is readable but row-level security returns no rows |
| `200` with rows in it | **stop** — the `revoke all` / `grant insert` lines did not take, or row-level security is off. Do not ship the key, and do not put it in `js/config.js` |
| `404` | the table is missing (§3.2) — fix that first, then repeat this check |

**c. The plan for the scoped query.** The website's read is
`select … where pet_key = <pet> or device_key = <collar> order by ts desc limit 25`.
In **SQL Editor**, after a few hundred rows have arrived:

```sql
analyze public.readings;

explain analyze
select id, temp, species, device_id, pet_id, ts
from public.readings
where pet_key = 'PET-A' or device_key = 'CAN360-01'
order by ts desc
limit 25;
```

| What you see | What it means |
|---|---|
| `Index Scan using readings_pet_key_ts_idx` / `readings_device_key_ts_idx`, or a `BitmapOr` of both | pass — the filter is served by an index |
| `Seq Scan on readings` **with only a handful of rows** | normal: on a tiny table Postgres skips the index on purpose. Judge the plan only once the collar has been pushing for a while |
| `Seq Scan on readings` on a table with thousands of rows | the key columns or their indexes are missing — `schema.sql` was never run, or an older copy was. Re-run the whole file from §3.2 |
| `Index Scan using readings_ts_idx` alone | the query was written against the raw `device_id`/`pet_id` columns; the server must filter on `device_key`/`pet_key` |
| `column "pet_key" does not exist` | the table predates this guide — re-run `schema.sql`, which adds the columns without touching the rows |

The rows themselves are unimportant (a handful of milliseconds either way). The
plan shape is the point: a scoped read that falls back to scanning every
collar's history is the difference between a snappy panel and a slow one once
the feed has been running for a month.

### 3.6 Notes

- A free Supabase project **pauses after 7 days without a request**. A collar
  pushing every 15 seconds never pauses it; if you stop testing for a week,
  open the dashboard and restore the project (data is kept).
- Rollback: set `READINGS_SOURCE = "firebase"` in `js/config.js` to read the old
  Firestore `readings` collection again. Nothing else has to change.
- The optional 90-day prune at the bottom of `schema.sql` keeps the free 500 MB
  comfortable for years: ten collars at 15 seconds write about 40 MB a month.

---

## 4. Pets, reports and registrations: Supabase primary, Firestore backup

Supabase is the **primary** store for everything the app creates — animals,
screening reports and vet registrations. Firestore is written **alongside** as
the **backup**, so both databases hold every record and either one can answer
alone.

Only the collar's readings use a database key in the browser. Everything in this
section goes through `/api/data`, which verifies the account's Firebase token,
scopes every query to that account's uid and connects with the secret key. The
tables grant the public roles nothing at all, so the publishable key on the
collar cannot reach a pet or a report.

### 4.1 Nothing new to install in Vercel

`/api/data` reads the same three variables §3.4 already sets — `SUPABASE_URL`,
`SUPABASE_SERVICE_ROLE_KEY`, `FIREBASE_WEB_API_KEY` — and ships beside
`/api/readings` on your next redeploy. Re-run `schema.sql` (§3.2) once if you ran
an older copy: it adds the four tables.

### 4.2 Let your own account use the vet panel

The server decides who may see the review queue by reading the Supabase copies
of `applications` (approved vets) and `admins` (site admins). Firebase still
creates the first admin in the console; tell Supabase about that same uid once,
in **SQL Editor** (Authentication → Users copy the **User UID**):

```sql
insert into public.admins (id, role)
values ('<your-firebase-uid>', 'admin')
on conflict (id) do nothing;
```

Vet approvals need nothing extra: approving a registration in the Vet panel
writes `status = 'approved'` to both databases, and that same row is what the
server checks on the next request.

### 4.3 What happens when one side is down

| Situation | What the app does |
|---|---|
| Both up | writes Supabase, then copies the record into Firestore; reads answer from Supabase |
| Supabase unreachable / not deployed | writes Firestore, queues the change, shows the record as normal; the queue replays on the next successful call |
| Firestore down or its rules refuse | the record is already in Supabase, which is the primary — nothing is lost, the backup copy catches up later |
| Signed out | nothing remote: animals stay in this browser, exactly as before |
| Not deployed at all (`npm start`) | `/api/data` is absent, so every read falls back to Firestore and every write lands there — the pre-Supabase behaviour |

The first time you load the app after switching, anything filed in Firestore
earlier is copied up to Supabase automatically (animals on the pets screen,
reports on the reports screen), so the change of primary does not look like
losing everything.

**Accounts stay in Firebase Auth.** Email and password cannot be mirrored into a
second auth provider — two systems cannot share a password — so the login stays
where it is and both databases file the data under the same Firebase uid.

### 4.4 Prove it works

1. Sign in, add an animal, save a screening.
2. Supabase → **Table Editor → pets**, then **reports**: your row is there, with
   your uid in `owner_uid` and the whole record in `data`.
3. Firebase console → **Firestore Database → pets / reports**: the same records
   are there too.
4. Rename the animal in the app, reload: the change is in both tables.
5. Break the primary on purpose — Vercel → Settings → Environment Variables,
   blank `SUPABASE_URL`, redeploy. Add an animal: it saves (Firestore), and the
   screen still lists everything. Restore the variable, redeploy, reload: the
   animal shows up in Supabase's `pets` table, replayed from the queue.

| Symptom | Cause |
|---|---|
| animals and reports disappeared after switching | `schema.sql` was not re-run (`pets` is missing → `/api/data` answers 502), or `/api/data` was not deployed |
| the app works but Supabase's `pets` table stays empty | `/api/data` is missing, or one of the three Vercel variables is blank — signed in, the reads fall back to Firestore and look normal |
| the Vet panel queue is empty for a vet | that account's `applications` row is not `approved` in Supabase (see §4.2 — vet approvals mirror themselves, admin access needs the one-time insert) |
| "Only a site admin can approve registrations" | the uid is not in `public.admins` yet — run the `insert` from §4.2 |

### 4.5 Switching back

Set `DATA_SOURCE = "firebase"` in `js/config.js` and redeploy. Pets, reports and
registrations go back to Firestore only; nothing in either database is deleted,
so switching forward again picks up where it left off.
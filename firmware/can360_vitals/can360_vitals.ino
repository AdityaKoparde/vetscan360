// ============================================================================
// VETSCAN 360 — Can360 vitals firmware (Tier 2)
// Board: ESP32 Dev Module    Arduino IDE → Tools → Board → ESP32 Dev Module
//
// Wiring (per your Can360 circuit diagram, final — no servo):
//   DS18B20  VCC → 3.3V | DQ → GPIO4 (with 4.7k pull-up to 3.3V) | GND → GND
//   OLED     SDA → GPIO21 | SCL → GPIO22 | VCC → 3.3V | GND → GND  (I2C 0x3C)
//   Buzzer   + → GPIO27 | GND → GND
//
// Behaviour: reads temperature → shows on OLED → beeps if out of range →
//            POSTs the reading to Supabase (Tier 2). If Wi-Fi/POST fails,
//            the OLED and buzzer keep working — that is the built-in fallback.
//
// Every row carries the fields the web app relies on:
//   temp       °C — the table itself refuses anything outside 20–50
//   species    lower case: cow | dog | cat   (matches js/pets.js)
//   device_id  this collar's id — type the SAME id on the animal's record
//   pet_id     optional, only when PET_ID is set below
//   ts         filled in by the database (default now())
//
// There is no clock to sync any more: the database stamps the row, so the
// collar only needs Wi-Fi before it can push.
//
// Schema and policies: supabase/schema.sql. The publishable key may INSERT a
// reading and nothing else — it can never read the table back.
//
// Demo mode without a network: set CLOUD_PUSH to false. Readings are still
// shown locally and printed to the Serial Monitor at 115200 baud.
// ============================================================================

#include <WiFi.h>
#include <HTTPClient.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>

// ------------------- CONFIG — FILL THESE IN (INSTALL.md §3) -------------------
const char* WIFI_SSID = "YOUR_WIFI_SSID";
const char* WIFI_PASS = "YOUR_WIFI_PASSWORD";

// Supabase → Settings → API Keys → Project URL and the PUBLISHABLE key
// (`sb_publishable_…`; on a project that still has the legacy `anon` JWT, that
// works too — same role). The publishable key is meant to be public: on this
// table it can only INSERT. NEVER put the secret key (`sb_secret_…`) or the
// legacy `service_role` key here — that one ignores every rule in schema.sql,
// and anything flashed to an ESP32 can be read back out of the chip.
const char* SUPABASE_URL             = "https://YOURPROJECT.supabase.co";
const char* SUPABASE_PUBLISHABLE_KEY = "sb_publishable_...";

// The id you type into "Collar / device ID" on the animal's record in the app.
// A reading is only ever used for the animal whose record carries this id.
const char* DEVICE_ID = "CAN360-01";

// Leave empty to let the owner pick the animal on screen. Set it to pin this
// collar to one animal only.
const char* PET_ID = "";

const bool CLOUD_PUSH = true;   // false = OLED + buzzer only, no network
// ------------------------------------------------------------------------------

#define ONE_WIRE_PIN   4     // DS18B20 DQ
#define BUZZER_PIN     27
#define SCREEN_W       128
#define SCREEN_H       64
#define SCREEN_ADDR    0x3C

// Species normal ranges (°C) — same tables as js/cards.js
const float NORMAL_LO[] = { 38.0, 38.3, 38.1 }; // cow, dog, cat
const float NORMAL_HI[] = { 39.2, 39.2, 39.2 };
const char* SPECIES_TAG[]  = { "cow", "dog", "cat" }; // what the web app expects
const char* SPECIES_NAME[] = { "COW", "DOG", "CAT" }; // what the OLED shows
int speciesIndex = 0;   // set this for the animal this collar is on

OneWire oneWire(ONE_WIRE_PIN);
DallasTemperature sensors(&oneWire);
Adafruit_SSD1306 display(SCREEN_W, SCREEN_H, &Wire, -1);

float lastTemp = NAN;
String lastStatus = "boot";
unsigned long lastRead = 0, lastPush = 0;

void setup() {
  Serial.begin(115200);
  pinMode(BUZZER_PIN, OUTPUT);
  sensors.begin();
  if (!display.begin(SSD1306_SWITCHCAPVCC, SCREEN_ADDR)) {
    Serial.println("OLED not found — continuing headless");
  }
  splash();

  WiFi.begin(WIFI_SSID, WIFI_PASS);
  Serial.print("Connecting to WiFi");
  unsigned long t = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - t < 15000) {
    delay(250); Serial.print(".");
  }
  Serial.println();
  lastStatus = (WiFi.status() == WL_CONNECTED) ? "WiFi OK" : "offline (local only)";
  Serial.println("Status: " + lastStatus);
}

void splash() {
  display.clearDisplay();
  display.setTextColor(SSD1306_WHITE);
  display.setTextSize(1);
  display.setCursor(20, 12); display.print("VETSCAN 360");
  display.setTextSize(2);
  display.setCursor(28, 32); display.print("Can360");
  display.display();
  tone(BUZZER_PIN, 1800, 80); delay(200); noTone(BUZZER_PIN);
  delay(1200);
}

void loop() {
  unsigned long now = millis();

  // --- read every 3s ---
  if (now - lastRead >= 3000) {
    lastRead = now;
    sensors.requestTemperatures();
    float t = sensors.getTempCByIndex(0);
    if (t > -50) lastTemp = t;               // -127 = sensor fault, keep last value
    draw();
    Serial.printf("[%lu ms] temp=%.2f C  %s\n", now, lastTemp, lastStatus.c_str());
  }

  // --- alert if outside species range ---
  if (!isnan(lastTemp) &&
      (lastTemp < NORMAL_LO[speciesIndex] || lastTemp > NORMAL_HI[speciesIndex])) {
    tone(BUZZER_PIN, 2200, 120); delay(150); noTone(BUZZER_PIN);
  }

  // --- push to Supabase every 15s (Tier 2) ---
  if (CLOUD_PUSH && WiFi.status() == WL_CONNECTED &&
      !isnan(lastTemp) && now - lastPush >= 15000) {
    lastPush = now;
    pushReading(lastTemp);
  }

  delay(250);
}

void draw() {
  display.clearDisplay();
  display.setTextSize(1);
  display.setCursor(0, 0);
  display.print("VETSCAN360  ");
  display.print(SPECIES_NAME[speciesIndex]);
  if (isnan(lastTemp)) {
    display.setCursor(0, 28); display.setTextSize(2); display.print("--.- C");
  } else {
    display.setCursor(0, 24); display.setTextSize(2);
    display.print(lastTemp, 1); display.print("C");
    bool high = lastTemp > NORMAL_HI[speciesIndex];
    bool low  = lastTemp < NORMAL_LO[speciesIndex];
    display.setTextSize(1);
    display.setCursor(0, 48);
    if (high)      display.print("! HIGH - SEE VET");
    else if (low)  display.print("! LOW - SEE VET");
    else           display.print("within normal range");
  }
  display.setCursor(90, 56);
  display.print(lastStatus == "WiFi OK" ? "WiFi" : "loc");
  display.display();
}

// Supabase REST: POST one row into the `readings` table.
// supabase/schema.sql allows the publishable key to INSERT only, the table
// refuses a temperature outside 20–50 °C, and `ts` is stamped by the database —
// so the collar needs no clock, only Wi-Fi.
void pushReading(float temp) {
  String url = String(SUPABASE_URL) + "/rest/v1/readings";

  String body = "{\"temp\":" + String(temp, 2) +
                ",\"species\":\"" + String(SPECIES_TAG[speciesIndex]) + "\"" +
                ",\"device_id\":\"" + String(DEVICE_ID) + "\"";
  if (strlen(PET_ID) > 0) {
    body += ",\"pet_id\":\"" + String(PET_ID) + "\"";
  }
  body += "}";

  HTTPClient http;
  http.begin(url);
  http.addHeader("Content-Type", "application/json");
  // `apikey` only. Publishable and secret keys are not JWTs, so repeating one
  // as `Authorization: Bearer …` makes Supabase parse it as a token and answer
  // 401 Invalid JWT. The gateway resolves this header to the anon role, which
  // is the role schema.sql's insert policy is written for.
  http.addHeader("apikey", SUPABASE_PUBLISHABLE_KEY);
  http.addHeader("Prefer", "return=minimal");
  int code = http.POST(body);
  lastStatus = (code >= 200 && code < 300) ? "WiFi OK" : ("POST " + String(code));
  Serial.printf("POST %d -> %s\n", code, lastStatus.c_str());
  http.end();
}

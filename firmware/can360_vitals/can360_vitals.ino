#include <WiFi.h>
#include <HTTPClient.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>

const char* WIFI_SSID = "YOUR_WIFI_SSID";
const char* WIFI_PASS = "YOUR_WIFI_PASSWORD";
const char* SUPABASE_URL             = "https://enoamxuuqvtuhochfzdw.supabase.co";
const char* SUPABASE_PUBLISHABLE_KEY = "sb_publishable_pZWcGjRB_8AguRrZIq_6gA_0U-I2n7M";
const char* DEVICE_ID = "CAN360-01";
const char* PET_ID = "";
const bool CLOUD_PUSH = true;

#define ONE_WIRE_PIN   4 
#define BUZZER_PIN     27
#define SCREEN_W       128
#define SCREEN_H       64
#define SCREEN_ADDR    0x3C

const float NORMAL_LO[] = { 38.0, 38.3, 38.1 };
const float NORMAL_HI[] = { 39.2, 39.2, 39.2 };
const char* SPECIES_TAG[]  = { "cow", "dog", "cat" };
const char* SPECIES_NAME[] = { "COW", "DOG", "CAT" };
int speciesIndex = 0;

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

  if (now - lastRead >= 3000) {
    lastRead = now;
    sensors.requestTemperatures();
    float t = sensors.getTempCByIndex(0);
    if (t > -50) lastTemp = t;
    draw();
    Serial.printf("[%lu ms] temp=%.2f C  %s\n", now, lastTemp, lastStatus.c_str());
  }

  if (!isnan(lastTemp) &&
      (lastTemp < NORMAL_LO[speciesIndex] || lastTemp > NORMAL_HI[speciesIndex])) {
    tone(BUZZER_PIN, 2200, 120); delay(150); noTone(BUZZER_PIN);
  }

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

  http.addHeader("apikey", SUPABASE_PUBLISHABLE_KEY);
  http.addHeader("Prefer", "return=minimal");
  int code = http.POST(body);
  lastStatus = (code >= 200 && code < 300) ? "WiFi OK" : ("POST " + String(code));
  Serial.printf("POST %d -> %s\n", code, lastStatus.c_str());
  http.end();
}
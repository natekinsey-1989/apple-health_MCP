# apple-health-mcp

MCP server that ingests Apple Health data (nutrition from Alma, body weight) via an iOS Shortcut
and exposes it to Claude for daily health analysis alongside Whoop and Garmin data.

---

## Architecture

```
Alma (HealthKit sync ON)  ──┐
Body weight app            ─┤─→ Apple Health (iPhone)
                             │         │
                             │   iOS Shortcut (6:30am daily)
                             │   Reads yesterday's data → POST /ingest
                             │         │
                             └─────────▼
                               Railway MCP Server
                               SQLite on Volume
                                       │
                                  GET /sse
                                       │
                                    Claude
                              get_nutrition()
                              get_body_weight()
                              get_health_summary()
                              get_nutrition_range()
```

---

## Step 1 — Deploy to Railway

### 1a. Create project

1. Go to [railway.app](https://railway.app) and create a new project
2. Choose **Deploy from GitHub repo** and connect this repository
3. Railway will auto-detect Node.js and run `node index.js`

### 1b. Attach a Volume (CRITICAL — do this before first deploy)

Without a volume, your SQLite database resets every time Railway redeploys the service.

1. In your Railway project, click your service → **Volumes** tab
2. Click **Add Volume**
3. Set **Mount Path** to `/data`
4. Click **Add**

### 1c. Set environment variables

In Railway → your service → **Variables** tab, add:

| Variable | Value |
|---|---|
| `INGEST_TOKEN` | A strong random secret (run `openssl rand -hex 32` in Terminal to generate one) |
| `DB_PATH` | `/data/health.db` |

Do not set `PORT` — Railway sets this automatically.

### 1d. Confirm deployment

After deploy, visit `https://your-app.railway.app/health` — you should see:
```json
{ "status": "ok", "timestamp": "...", "last_ingest": null }
```

---

## Step 2 — Enable Alma HealthKit Sync

1. Upgrade to **Alma Premium** ($19/month or $199/year)
2. In Alma → Settings → **Connect to Apple Health** → enable sync
3. Verify in the iPhone Health app: **Browse → Nutrition** — you should see calories and macros logged by Alma

---

## Step 3 — Build the iOS Shortcut

Create this Shortcut in the **Shortcuts** app on your iPhone. Set it to run via an **Automation** at **6:30am daily**.

### What the Shortcut does

1. Reads yesterday's nutrition data from Apple Health
2. Reads the most recent body weight from Apple Health
3. Formats everything as JSON
4. POSTs to your Railway `/ingest` endpoint

### JSON payload format

```json
{
  "date": "2026-03-22",
  "nutrition": {
    "calories": 2100,
    "protein_g": 165,
    "carbs_g": 210,
    "fat_g": 70,
    "fiber_g": 28
  },
  "body_weight": {
    "weight_lbs": 178.2,
    "timestamp": "2026-03-22T07:30:00Z"
  }
}
```

### Shortcut steps (build in order)

1. **Get Current Date** → format as `YYYY-MM-DD` → save as `today`
2. **Date** (yesterday) → subtract 1 day from Current Date → format as `YYYY-MM-DD` → save as `target_date`
3. **Find Health Samples** where:
   - Type = **Dietary Energy** (calories)
   - Date is yesterday
   - Aggregate: Sum
   → save as `calories`
4. **Find Health Samples** where:
   - Type = **Dietary Protein**
   - Date is yesterday
   - Aggregate: Sum
   → save as `protein_g`
5. **Find Health Samples** — Dietary Carbohydrates, yesterday, Sum → `carbs_g`
6. **Find Health Samples** — Dietary Fat Total, yesterday, Sum → `fat_g`
7. **Find Health Samples** — Dietary Fiber, yesterday, Sum → `fiber_g`
8. **Find Health Samples** — Body Mass, most recent → `weight_lbs` (convert kg→lbs if needed)
9. **Dictionary** — build JSON:
   ```
   date           → target_date
   nutrition      → { calories, protein_g, carbs_g, fat_g, fiber_g }
   body_weight    → { weight_lbs }
   ```
10. **Get Contents of URL**:
    - URL: `https://your-app.railway.app/ingest`
    - Method: `POST`
    - Headers: `Authorization: Bearer YOUR_INGEST_TOKEN`
    - Request Body: JSON (the dictionary from step 9)
11. **Show Result** (optional, for debugging)

### Automate it

Shortcuts app → **Automation** tab → **New Automation** → **Time of Day** → 6:30 AM → Daily → add the Shortcut → **Run Immediately** (turn off "Ask Before Running")

---

## Step 4 — Connect to Claude

In your Claude Desktop `claude_desktop_config.json`, add:

```json
{
  "mcpServers": {
    "apple-health": {
      "url": "https://your-app.railway.app/sse"
    }
  }
}
```

Restart Claude Desktop. You should see `apple-health-mcp` in the connected servers list.

---

## MCP Tools Available to Claude

| Tool | Description |
|---|---|
| `get_nutrition(date?)` | Calories, protein, carbs, fat, fiber for a date. Defaults to today. |
| `get_body_weight(date?)` | Body weight for a date, or most recent if omitted. |
| `get_health_summary(date?)` | Combined nutrition + weight. Includes data freshness flag. |
| `get_nutrition_range(start, end)` | Full date range with daily detail and averages. |

### Example Claude prompts

- *"Show me today's nutrition and Whoop recovery — how should I adjust lunch?"*
- *"Run a Honeymoon Lean check: my nutrition for the past 7 days vs. my protein target of 165g."*
- *"Compare my average calories this week against my training strain from Garmin."*

---

## Troubleshooting

**Shortcut posts but `/health` shows `last_ingest: null`**
→ Check Railway logs for errors. Likely the Volume isn't mounted or `DB_PATH` isn't set.

**401 Unauthorized from Shortcut**
→ Make sure the Shortcut header is exactly `Authorization: Bearer YOUR_INGEST_TOKEN` with no extra spaces.

**Nutrition shows null values**
→ Alma HealthKit sync may not be writing all macro fields. Check iPhone Health app directly under Browse → Nutrition → confirm protein, carbs, fat appear. If only calories show, check Alma settings.

**Claude can't connect**
→ Confirm the Railway URL is correct and the service is deployed. Test by visiting `/health` in a browser.

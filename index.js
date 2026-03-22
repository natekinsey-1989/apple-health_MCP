/**
 * index.js — Apple Health MCP Server
 *
 * Two responsibilities:
 *   1. POST /ingest  — receives daily health data from your iOS Shortcut
 *   2. GET  /sse     — MCP connection point for Claude
 *      POST /messages — MCP message handler
 *
 * Deploy to Railway. Set environment variables:
 *   INGEST_TOKEN  — secret bearer token your iOS Shortcut sends
 *   DB_PATH       — path to SQLite file, should be on a Railway Volume (e.g. /data/health.db)
 *   PORT          — set automatically by Railway, do not override
 */

import 'dotenv/config';
import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { z } from 'zod';
import { dbOps } from './db.js';

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const INGEST_TOKEN = process.env.INGEST_TOKEN;

if (!INGEST_TOKEN) {
  console.warn('⚠️  INGEST_TOKEN is not set. The /ingest endpoint is unprotected!');
}

// ─── Auth middleware ───────────────────────────────────────────────────────────
function requireIngestAuth(req, res, next) {
  const auth = req.headers.authorization;
  if (INGEST_TOKEN && auth !== `Bearer ${INGEST_TOKEN}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

// ─── Health check ──────────────────────────────────────────────────────────────
// Railway uses this to confirm the server is running.
app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    last_ingest: dbOps.getLastIngestDate(),
  });
});

// ─── Ingest endpoint ───────────────────────────────────────────────────────────
// Called every morning by your iOS Shortcut.
// Accepts nutrition data from Alma (via Apple Health) and optional body weight.
//
// Expected JSON body:
// {
//   "date": "2026-03-22",
//   "nutrition": {
//     "calories": 2100,
//     "protein_g": 165,
//     "carbs_g": 210,
//     "fat_g": 70,
//     "fiber_g": 28
//   },
//   "body_weight": {
//     "weight_lbs": 178.2,
//     "timestamp": "2026-03-22T07:30:00Z"   ← optional
//   }
// }

app.post('/ingest', requireIngestAuth, (req, res) => {
  const { date, nutrition, body_weight } = req.body;

  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: 'date is required in YYYY-MM-DD format' });
  }

  const result = { date, ingested: {} };

  if (nutrition) {
    dbOps.upsertNutrition(date, nutrition);
    result.ingested.nutrition = true;
  }

  if (body_weight) {
    dbOps.upsertBodyWeight(date, body_weight);
    result.ingested.body_weight = true;
  }

  if (!nutrition && !body_weight) {
    return res.status(400).json({ error: 'Provide at least one of: nutrition, body_weight' });
  }

  console.log(`✓ Ingested [${date}]:`, result.ingested);
  res.json({ success: true, ...result });
});

// ─── MCP Server ────────────────────────────────────────────────────────────────
const server = new McpServer({
  name: 'apple-health-mcp',
  version: '1.0.0',
});

// Tool 1: Get nutrition for a specific date
server.tool(
  'get_nutrition',
  'Get daily nutrition totals from Alma for a given date: calories, protein, carbs, fat, fiber.',
  {
    date: z.string().optional().describe(
      'Date in YYYY-MM-DD format. Defaults to today.'
    ),
  },
  async ({ date }) => {
    const target = date ?? today();
    const data = dbOps.getNutrition(target);

    if (!data) {
      return text(
        `No nutrition data for ${target}.\n` +
        `Last successful ingest: ${dbOps.getLastIngestDate() ?? 'never'}.\n` +
        `Check that Alma HealthKit sync is enabled and the iOS Shortcut ran this morning.`
      );
    }

    return text(JSON.stringify({
      date: target,
      calories:   data.calories,
      protein_g:  data.protein_g,
      carbs_g:    data.carbs_g,
      fat_g:      data.fat_g,
      fiber_g:    data.fiber_g,
      last_updated: data.updated_at,
    }, null, 2));
  }
);

// Tool 2: Get body weight for a date (or most recent)
server.tool(
  'get_body_weight',
  'Get body weight reading for a given date, or the most recent available if no date is specified.',
  {
    date: z.string().optional().describe(
      'Date in YYYY-MM-DD format. Omit to get the most recent reading.'
    ),
  },
  async ({ date }) => {
    const data = date ? dbOps.getBodyWeight(date) : dbOps.getLatestBodyWeight();

    if (!data) {
      return text(
        `No body weight data found${date ? ` for ${date}` : ''}. ` +
        `Log weight in Apple Health or a connected app (Withings, Garmin scale, etc.).`
      );
    }

    return text(JSON.stringify({
      date:       data.date,
      weight_lbs: data.weight_lbs,
      timestamp:  data.timestamp,
    }, null, 2));
  }
);

// Tool 3: Combined daily summary — ideal for morning health review
server.tool(
  'get_health_summary',
  'Get combined nutrition and body weight for a given date. Best used in morning health reviews alongside Whoop recovery and Garmin training data.',
  {
    date: z.string().optional().describe(
      'Date in YYYY-MM-DD format. Defaults to today.'
    ),
  },
  async ({ date }) => {
    const target = date ?? today();
    const nutrition  = dbOps.getNutrition(target);
    const bodyWeight = dbOps.getBodyWeight(target) ?? dbOps.getLatestBodyWeight();

    return text(JSON.stringify({
      date: target,
      nutrition: nutrition
        ? {
            calories:  nutrition.calories,
            protein_g: nutrition.protein_g,
            carbs_g:   nutrition.carbs_g,
            fat_g:     nutrition.fat_g,
            fiber_g:   nutrition.fiber_g,
          }
        : null,
      body_weight_lbs: bodyWeight?.weight_lbs ?? null,
      weight_date:     bodyWeight?.date ?? null,
      data_freshness: {
        nutrition_logged:  !!nutrition,
        last_ingest_date:  dbOps.getLastIngestDate(),
      },
    }, null, 2));
  }
);

// Tool 4: Nutrition over a date range — for trend analysis and Honeymoon Lean tracking
server.tool(
  'get_nutrition_range',
  'Get nutrition data across a date range. Use for weekly averages, macro trends, or Honeymoon Lean progress tracking.',
  {
    start_date: z.string().describe('Start date in YYYY-MM-DD format'),
    end_date:   z.string().describe('End date in YYYY-MM-DD format'),
  },
  async ({ start_date, end_date }) => {
    const data = dbOps.getNutritionRange(start_date, end_date);

    if (!data.length) {
      return text(`No nutrition data between ${start_date} and ${end_date}.`);
    }

    // Calculate averages for convenience
    const avg = (key) => {
      const vals = data.map(r => r[key]).filter(v => v != null);
      return vals.length ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10 : null;
    };

    return text(JSON.stringify({
      range:   { start: start_date, end: end_date },
      days_logged: data.length,
      averages: {
        calories:  avg('calories'),
        protein_g: avg('protein_g'),
        carbs_g:   avg('carbs_g'),
        fat_g:     avg('fat_g'),
        fiber_g:   avg('fiber_g'),
      },
      daily: data.map(r => ({
        date:      r.date,
        calories:  r.calories,
        protein_g: r.protein_g,
        carbs_g:   r.carbs_g,
        fat_g:     r.fat_g,
        fiber_g:   r.fiber_g,
      })),
    }, null, 2));
  }
);

// ─── MCP SSE transport ─────────────────────────────────────────────────────────
// Maintains a map of active sessions so multiple Claude windows can connect.
const sseTransports = {};

app.get('/sse', async (req, res) => {
  const transport = new SSEServerTransport('/messages', res);
  sseTransports[transport.sessionId] = transport;

  res.on('close', () => {
    delete sseTransports[transport.sessionId];
  });

  await server.connect(transport);
});

app.post('/messages', async (req, res) => {
  const sessionId = req.query.sessionId;
  const transport = sseTransports[sessionId];

  if (!transport) {
    return res.status(404).json({ error: 'Session not found. Reconnect via /sse.' });
  }

  await transport.handlePostMessage(req, res);
});

// ─── Start ─────────────────────────────────────────────────────────────────────
app.listen(PORT, '0.0.0.0', () => {
  console.log(`✓ Apple Health MCP server running on port ${PORT}`);
  console.log(`  POST /ingest   ← iOS Shortcut sends data here`);
  console.log(`  GET  /sse      ← Claude connects here`);
  console.log(`  GET  /health   ← Railway health check`);
});

// ─── Helpers ───────────────────────────────────────────────────────────────────
function today() {
  return new Date().toISOString().slice(0, 10);
}

function text(str) {
  return { content: [{ type: 'text', text: str }] };
}

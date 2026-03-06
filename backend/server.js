const express = require("express");
const https   = require("https");

const app  = express();
const PORT = process.env.PORT || 3001;

// ── CORS ────────────────────────────────────────────────────
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin",  "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.sendStatus(200);
  next();
});
app.use(express.json());

// ── In-memory cache ─────────────────────────────────────────
let CACHE = { data: null, fetchedAt: null, status: "idle", nextFetch: null };

// ── Call Claude API ─────────────────────────────────────────
function callClaude(body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = https.request({
      hostname: "api.anthropic.com",
      path:     "/v1/messages",
      method:   "POST",
      headers: {
        "Content-Type":    "application/json",
        "Content-Length":  Buffer.byteLength(payload),
        "x-api-key":       process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01"
      }
    }, res => {
      let raw = "";
      res.on("data", c => raw += c);
      res.on("end", () => {
        try   { resolve(JSON.parse(raw)); }
        catch (e) { reject(new Error("Parse error: " + raw.slice(0,200))); }
      });
    });
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

// ── Extract JSON from text ──────────────────────────────────
function extractJSON(text) {
  for (const src of [text, text.replace(/```json|```/gi, "").trim()]) {
    try { const r = JSON.parse(src.trim()); if (r && !Array.isArray(r)) return r; } catch(_) {}
    try {
      const s = src.indexOf("{"), e = src.lastIndexOf("}");
      if (s !== -1 && e > s) { const r = JSON.parse(src.slice(s, e+1)); if (r && !Array.isArray(r)) return r; }
    } catch(_) {}
  }
  return null;
}

// ── Main data fetch (3 web searches → Claude formats JSON) ──
async function fetchData() {
  const today = new Date().toLocaleDateString("en-IN",{day:"2-digit",month:"short",year:"numeric"});
  const yr    = new Date().getFullYear();
  CACHE.status = "fetching";
  console.log(`[${new Date().toISOString()}] Fetching data...`);

  // Search 1 – Jobs
  const r1 = await callClaude({
    model: "claude-sonnet-4-20250514", max_tokens: 3000,
    tools: [{ type: "web_search_20250305", name: "web_search" }],
    messages: [{ role: "user", content:
      `Today is ${today}. Search web for latest Indian government job notifications.
Search: "sarkari naukri latest ${yr} notification apply online"
Search: "SSC IBPS SBI RRB UPSC recruitment ${yr} vacancy posts"
Search: sarkariresult.com latest jobs ${yr}
List every job: org, title, posts, last date, URL, apply link, eligibility, salary.` }]
  });
  const t1 = (r1.content||[]).filter(b=>b.type==="text").map(b=>b.text).join("\n");

  // Search 2 – Admit cards, results, answer keys
  const r2 = await callClaude({
    model: "claude-sonnet-4-20250514", max_tokens: 3000,
    tools: [{ type: "web_search_20250305", name: "web_search" }],
    messages: [{ role: "user", content:
      `Today is ${today}. Search web for:
Search: "admit card download ${yr} government exam"
Search: "exam result declared ${yr} government"
Search: "answer key released ${yr} government exam"
List all admit cards, results, and answer keys with URLs and dates.` }]
  });
  const t2 = (r2.content||[]).filter(b=>b.type==="text").map(b=>b.text).join("\n");

  // Search 3 – Deadlines & upcoming
  const r3 = await callClaude({
    model: "claude-sonnet-4-20250514", max_tokens: 2000,
    tools: [{ type: "web_search_20250305", name: "web_search" }],
    messages: [{ role: "user", content:
      `Today is ${today}. Search web for:
Search: "government job last date this week ${yr}"
Search: "upcoming government exam schedule ${yr}"
Find jobs closing in 14 days, upcoming exams next 6 months.` }]
  });
  const t3 = (r3.content||[]).filter(b=>b.type==="text").map(b=>b.text).join("\n");

  // Format as JSON
  const combined = [t1,t2,t3].join("\n\n---\n\n").slice(0,14000);
  const r4 = await callClaude({
    model: "claude-sonnet-4-20250514", max_tokens: 4096,
    messages: [{ role: "user", content:
`Today is ${today}. These are web search results about Indian government jobs:

${combined}

Extract all data. Return ONLY a raw JSON object — no markdown, no explanation, just JSON.

{
  "jobs":[{"id":1,"org":"SSC","title":"Full job title","posts":"N Posts","lastDate":"DD Mon ${yr}","isNew":true,"isHot":false,"url":"https://official.gov.in","applyLink":"https://apply.link","description":"About job","eligibility":"Qualification","salary":"Pay scale","category":"Group"}],
  "admit":[{"id":1,"org":"SSC","title":"Admit card name","examDate":"DD Mon ${yr}","isNew":true,"url":"https://link","description":"Details","steps":"Step 1\nStep 2","examCenter":"Cities"}],
  "results":[{"id":1,"org":"IBPS","title":"Result name","declaredOn":"DD Mon ${yr}","isNew":true,"url":"https://link","description":"Details","nextStep":"What to do next"}],
  "answerkey":[{"id":1,"org":"SSC","title":"Answer key name","type":"Answer Key","date":"DD Mon ${yr}","url":"https://link","description":"Details","objectionDate":"DD Mon ${yr}"}],
  "closing":[{"title":"Short name","daysLeft":3}],
  "upcoming":[{"exam":"Exam name","date":"DD Mon ${yr}"}],
  "stats":{"newJobs":0,"admitCards":0,"results":0,"closingSoon":0},
  "ticker":"🔴 headline 1 | 🔴 headline 2 | 🔴 headline 3"
}

Rules: Only real data from searches. Minimum 8 jobs, 5 admit cards, 5 results. Start with { end with }.` }]
  });

  const raw = (r4.content||[]).filter(b=>b.type==="text").map(b=>b.text).join("\n");
  const parsed = extractJSON(raw);
  if (!parsed || !parsed.jobs || parsed.jobs.length === 0) {
    throw new Error("Could not parse data from Claude response");
  }

  const now = new Date();
  const result = {
    jobs:      Array.isArray(parsed.jobs)      ? parsed.jobs      : [],
    admit:     Array.isArray(parsed.admit)     ? parsed.admit     : [],
    results:   Array.isArray(parsed.results)   ? parsed.results   : [],
    answerkey: Array.isArray(parsed.answerkey) ? parsed.answerkey : [],
    closing:   Array.isArray(parsed.closing)   ? parsed.closing   : [],
    upcoming:  Array.isArray(parsed.upcoming)  ? parsed.upcoming  : [],
    stats:     parsed.stats || {},
    ticker:    parsed.ticker || "",
    fetchedAt: now.toLocaleDateString("en-IN",{day:"2-digit",month:"short",year:"numeric"})
              +" "+now.toLocaleTimeString("en-IN",{hour:"2-digit",minute:"2-digit"}),
    fetchedTs: now.getTime()
  };

  // Auto-fill stats
  result.stats.newJobs     = result.stats.newJobs     || result.jobs.length;
  result.stats.admitCards  = result.stats.admitCards  || result.admit.length;
  result.stats.results     = result.stats.results     || result.results.length;
  result.stats.closingSoon = result.stats.closingSoon || result.closing.length;

  CACHE.data      = result;
  CACHE.fetchedAt = result.fetchedAt;
  CACHE.status    = "ok";
  console.log(`[${new Date().toISOString()}] ✅ Done — ${result.jobs.length} jobs, ${result.admit.length} admit, ${result.results.length} results`);
  return result;
}

// ── Scheduler: 8 AM & 6 PM ─────────────────────────────────
function scheduleNext() {
  const now   = new Date();
  const slots = [8, 18];
  const nextH = slots.find(h => h > now.getHours());
  const target = new Date(now);
  if (nextH !== undefined) {
    target.setHours(nextH, 0, 0, 0);
  } else {
    target.setDate(target.getDate() + 1);
    target.setHours(slots[0], 0, 0, 0);
  }
  CACHE.nextFetch = target.toISOString();
  const ms = target - now;
  console.log(`[Scheduler] Next fetch at ${target.toLocaleTimeString()} (${Math.round(ms/60000)} min)`);
  setTimeout(async () => {
    try   { await fetchData(); }
    catch (e) { console.error("Scheduled fetch error:", e.message); CACHE.status = "error"; }
    scheduleNext();
  }, ms);
}

// ── Routes ──────────────────────────────────────────────────
app.get("/",          (_, res) => res.json({ service:"SarkariAlert API", status:CACHE.status, fetchedAt:CACHE.fetchedAt||"never" }));
app.get("/api/status",(_, res) => res.json({ status:CACHE.status, fetchedAt:CACHE.fetchedAt||"never", nextFetch:CACHE.nextFetch, jobs:CACHE.data?.jobs?.length||0 }));

app.get("/api/data", (_, res) => {
  if (!CACHE.data) return res.status(503).json({ error:"Data loading, retry in 60 seconds" });
  res.json({ ...CACHE.data, nextFetch: CACHE.nextFetch });
});

app.post("/api/refresh", async (_, res) => {
  if (CACHE.status === "fetching") return res.json({ message:"Already fetching, please wait" });
  try   { const d = await fetchData(); res.json({ ok:true, jobs:d.jobs.length }); }
  catch (e) { CACHE.status="error"; res.status(500).json({ error:e.message }); }
});

// ── Boot ────────────────────────────────────────────────────
app.listen(PORT, async () => {
  console.log(`SarkariAlert API listening on port ${PORT}`);
  if (!process.env.ANTHROPIC_API_KEY) {
    return console.error("❌  Set ANTHROPIC_API_KEY in Render environment variables!");
  }
  try   { await fetchData(); }
  catch (e) { console.error("Boot fetch failed:", e.message); CACHE.status="error"; }
  scheduleNext();
});

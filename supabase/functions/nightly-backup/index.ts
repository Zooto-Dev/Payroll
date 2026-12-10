// nightly-backup: writes every backup table as CSV into the private "backups" bucket (backups/<YYYY-MM-DD>/<table>.csv),
// keeps the last 30 days and records the run in backup_runs. Triggered nightly by pg_cron (x-backup-token header) or
// on demand from the admin panel ("Run backup now", admin JWT).
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const KEEP_DAYS = 30;
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-backup-token", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json", ...CORS } });
const svc = () => createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const istDay = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ ok: true, service: "nightly-backup" });
  const s = svc();
  // who is asking: the cron job (token) or an admin from the panel (JWT)?
  const { data: internal } = await s.rpc("nx_backup_internal_token");
  const hdrTok = req.headers.get("x-backup-token") || "";
  let allowed = !!internal && hdrTok === internal, by = "pg_cron";
  if (!allowed) {
    const auth = req.headers.get("Authorization") || "";
    if (auth.startsWith("Bearer ")) {
      const me = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: auth } }, auth: { persistSession: false } });
      const { data: isAdmin } = await me.rpc("nx_is_admin_user");
      if (isAdmin) { allowed = true; by = "admin"; }
    }
  }
  if (!allowed) return json({ error: "Not authorised" }, 403);
  if (!internal) return json({ error: "Backup token is not configured" }, 500);

  const started = Date.now();
  const day = istDay();
  const { data: tables } = await s.rpc("nx_backup_tables");
  const errors: string[] = []; const counts: Record<string, number> = {}; let totalBytes = 0;
  for (const t of (tables as string[]) || []) {
    try {
      const { data: csv, error } = await s.rpc("nx_backup_csv", { p_token: internal, p_table: t });
      if (error) throw new Error(error.message);
      const text = String(csv || "");
      const blob = new Blob([text], { type: "text/csv" });
      const { error: upErr } = await s.storage.from("backups").upload(`${day}/${t}.csv`, blob, { contentType: "text/csv", upsert: true });
      if (upErr) throw new Error(upErr.message);
      counts[t] = Math.max(0, text.split("\r\n").length - 1); totalBytes += blob.size;
    } catch (e) { errors.push(t + ": " + String((e as Error).message || e).slice(0, 160)); }
  }
  // prune folders older than KEEP_DAYS
  try {
    const { data: folders } = await s.storage.from("backups").list("", { limit: 1000 });
    const cutoff = new Date(Date.now() - KEEP_DAYS * 86400000).toISOString().slice(0, 10);
    for (const f of folders || []) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(f.name) || f.name >= cutoff) continue;
      const { data: files } = await s.storage.from("backups").list(f.name, { limit: 1000 });
      if (files && files.length) await s.storage.from("backups").remove(files.map((x) => `${f.name}/${x.name}`));
    }
  } catch (e) { errors.push("prune: " + String(e).slice(0, 120)); }

  const secs = Math.round((Date.now() - started) / 1000);
  const okTables = Object.keys(counts).length;
  const status = errors.length ? (okTables ? "PARTIAL" : "FAILED") : "OK";
  await s.rpc("nx_backup_log", { p_token: internal, p_status: status, p_details: { day, by, tables: okTables, rows: Object.values(counts).reduce((a, b) => a + b, 0), bytes: totalBytes, seconds: secs, errors, where: "Supabase storage: backups/" + day, counts } });
  return json({ ok: status !== "FAILED", status, day, tables: okTables, bytes: totalBytes, seconds: secs, errors });
});

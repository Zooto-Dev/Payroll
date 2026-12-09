// cashfree-webhook: receives Cashfree Payouts V2 webhooks and settles the matching payout.
// Signature: x-webhook-signature = base64( HMAC-SHA256( x-webhook-timestamp + rawBody, client_secret ) )
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { json, mapTransfer, payoutIdOf, serviceClient } from "./_shared.ts";

async function validSignature(ts: string, raw: string, sig: string): Promise<boolean> {
  const secret = Deno.env.get("CASHFREE_CLIENT_SECRET");
  if (!secret || !ts || !sig) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(ts + raw));
  let s = ""; const b = new Uint8Array(mac);
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s) === sig;
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json({ ok: true, service: "cashfree-webhook" });
  const raw = await req.text();
  const ok = await validSignature(req.headers.get("x-webhook-timestamp") || "", raw, req.headers.get("x-webhook-signature") || "");
  const svc = serviceClient();
  let evt: any = {};
  try { evt = JSON.parse(raw); } catch (_) { return json({ error: "bad json" }, 400); }
  const type = String(evt?.type || "");
  const d = evt?.data || {};
  if (!ok) {
    // Nothing is ever changed on an unsigned message. Anything that looks like a transfer event is refused (401);
    // any other message (e.g. the dashboard's "Test & Add" ping) is only acknowledged so the webhook can be registered.
    const looksTransfer = type.startsWith("TRANSFER_") || !!d.transfer_id || !!d.cf_transfer_id;
    const hdr = { ts: req.headers.get("x-webhook-timestamp") || "", sig: (req.headers.get("x-webhook-signature") || "").slice(0, 12), ver: req.headers.get("x-webhook-version") || "", ua: req.headers.get("user-agent") || "" };
    console.log("unverified webhook", JSON.stringify({ type, looksTransfer, hdr, body: raw.slice(0, 400) }));
    const { error: aErr } = await svc.from("audit_log").insert({ actor: "cashfree-webhook", action: "payout_webhook_unverified", details: { type, len: raw.length, acted: false, headers: hdr, body: raw.slice(0, 400) } });
    if (aErr) console.error("audit insert failed", aErr.message);
    if (looksTransfer) return json({ error: "invalid signature" }, 401);
    return json({ ok: true, verified: false });
  }

  if (type.startsWith("TRANSFER_")) {
    const pid = payoutIdOf(d.transfer_id);
    if (pid) {
      const m = mapTransfer(d);
      const st = type === "TRANSFER_REVERSED" ? "REVERSED" : (type === "TRANSFER_FAILED" || type === "TRANSFER_REJECTED") ? "FAILED" : m.status;
      await svc.rpc("nx_payout_settle", { p_payout_id: pid, p_status: st, p_provider_id: d.cf_transfer_id ? String(d.cf_transfer_id) : null, p_utr: d.transfer_utr || null, p_error: st === "PAID" ? null : (m.note || type) });
    } else {
      await svc.from("audit_log").insert({ actor: "cashfree-webhook", action: "payout_webhook_unmatched", details: { type, transfer_id: d.transfer_id, cf_transfer_id: d.cf_transfer_id } });
    }
  } else if (type === "LOW_BALANCE_ALERT" || type === "CREDIT_CONFIRMATION") {
    await svc.from("audit_log").insert({ actor: "cashfree-webhook", action: "payout_" + type.toLowerCase(), details: d });
  }
  return json({ ok: true });
});

// Shared Cashfree Payouts V2 helpers (Deno / Supabase Edge Functions)
import { createClient } from "jsr:@supabase/supabase-js@2";

export const CF_ENV = (Deno.env.get("CASHFREE_ENV") || "sandbox").toLowerCase();
// Cashfree insists on IP whitelisting. Edge functions have no fixed IP, so when CASHFREE_RELAY_URL is set every
// Cashfree call goes through our own fixed-IP relay (relay/Caddyfile), which forwards it unchanged.
const RELAY_URL = (Deno.env.get("CASHFREE_RELAY_URL") || "").replace(/\/+$/, "");
export const CF_BASE = RELAY_URL
  ? `${RELAY_URL}/${CF_ENV === "production" ? "prod" : "sandbox"}/payout`
  : (CF_ENV === "production" ? "https://api.cashfree.com/payout" : "https://sandbox.cashfree.com/payout");
export const CF_API_VERSION = "2024-01-01";

export function cfConfigured(): string | null {
  if (!Deno.env.get("CASHFREE_CLIENT_ID") || !Deno.env.get("CASHFREE_CLIENT_SECRET")) {
    return "Gateway keys are not configured yet (CASHFREE_CLIENT_ID / CASHFREE_CLIENT_SECRET missing in Edge Function secrets).";
  }
  return null;
}

export function serviceClient() {
  return createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
}
export function callerClient(authHeader: string) {
  return createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: authHeader } }, auth: { persistSession: false },
  });
}

function pemToDer(pem: string): ArrayBuffer {
  const b64 = pem.replace(/\\n/g, "\n").replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "");
  const bin = atob(b64);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return buf.buffer;
}
// 2FA signature: base64( RSA-OAEP(SHA-1, MGF1) encrypt of "<client_id>.<unix seconds>" ) — valid 5 minutes
export async function cfSignature(): Promise<string | null> {
  const pem = Deno.env.get("CASHFREE_PUBLIC_KEY");
  if (!pem) return null;
  const key = await crypto.subtle.importKey("spki", pemToDer(pem), { name: "RSA-OAEP", hash: "SHA-1" }, false, ["encrypt"]);
  const data = new TextEncoder().encode(`${Deno.env.get("CASHFREE_CLIENT_ID")}.${Math.floor(Date.now() / 1000)}`);
  const enc = await crypto.subtle.encrypt({ name: "RSA-OAEP" }, key, data);
  let s = ""; const bytes = new Uint8Array(enc);
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}
export async function cfHeaders(): Promise<Record<string, string>> {
  const h: Record<string, string> = {
    "Content-Type": "application/json",
    "x-client-id": Deno.env.get("CASHFREE_CLIENT_ID")!,
    "x-client-secret": Deno.env.get("CASHFREE_CLIENT_SECRET")!,
    "x-api-version": CF_API_VERSION,
    "x-request-id": crypto.randomUUID(),
  };
  if (RELAY_URL) h["X-Relay-Key"] = Deno.env.get("CASHFREE_RELAY_KEY") || "";
  let sig: string | null = null;
  try { sig = await cfSignature(); } catch (e) { console.error("2FA signature failed (check CASHFREE_PUBLIC_KEY is the full PEM text):", String(e).slice(0, 200)); }
  if (sig) h["x-cf-signature"] = sig;
  console.log("cashfree request", JSON.stringify({ env: CF_ENV, via_relay: !!RELAY_URL, signature_attached: !!sig, public_key_len: (Deno.env.get("CASHFREE_PUBLIC_KEY") || "").length, client_id_len: (Deno.env.get("CASHFREE_CLIENT_ID") || "").length }));
  return h;
}

export type Mapped = { status: "PAID" | "PROCESSING" | "FAILED" | "REVERSED"; note: string };
// Cashfree transfer status -> our payout status. SUCCESS counts as paid only with status_code COMPLETED.
export function mapTransfer(t: any): Mapped {
  const st = String(t?.status || "").toUpperCase();
  const code = String(t?.status_code || "").toUpperCase();
  const desc = String(t?.status_description || t?.message || "").slice(0, 300);
  if (st === "SUCCESS" && (code === "" || code === "COMPLETED")) return { status: "PAID", note: desc };
  if (st === "SUCCESS") return { status: "PROCESSING", note: "Sent to beneficiary (" + code + ")" };
  if (st === "REVERSED") return { status: "REVERSED", note: desc || "Reversed by the bank" };
  if (st === "FAILED" || st === "REJECTED" || st === "MANUALLY_REJECTED") {
    let note = (code ? code + ": " : "") + (desc || "Transfer " + st.toLowerCase());
    // Cashfree has UPI payouts from the wallet disabled (their partner-bank issue);
    // this is the error their side returns for a UPI-mode attempt.
    if (code === "ERROR_SELECTING_FUND_SOURCE") {
      note = "UPI payouts are currently disabled by the gateway. Add the employee's bank account and IFSC to the profile and pay again via bank transfer. (" + note + ")";
    }
    return { status: "FAILED", note };
  }
  return { status: "PROCESSING", note: st + (code ? " / " + code : "") };
}

export function json(body: unknown, status = 200, extra: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...CORS, ...extra } });
}
export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
export const transferIdOf = (payoutId: number | string) => `NXP_${payoutId}`;
export const payoutIdOf = (transferId: string) => { const m = String(transferId || "").match(/^NXP_(\d+)$/); return m ? Number(m[1]) : null; };

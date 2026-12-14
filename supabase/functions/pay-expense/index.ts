// pay-expense: pays an employee's approved expense claims through Cashfree Payouts (V2).
// Called from the admin panel with the admin's own login (JWT). Steps:
//   1. nx_payout_begin (runs as the caller: checks admin rights, payout switch, caps, payee details; locks the claims)
//   2. POST /transfers to Cashfree (idempotent transfer_id = NXP_<payout id>)
//   3. nx_payout_settle with the result. Also: action "status" / "sync" to refresh pending payouts.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { CF_BASE, CF_ENV, CORS, callerClient, cfConfigured, cfHeaders, json, mapTransfer, serviceClient, transferIdOf } from "./_shared.ts";

const clean = (s: string, re: RegExp, max: number) => String(s || "").replace(re, " ").replace(/\s+/g, " ").trim().slice(0, max);

async function sha10(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d)).map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 10);
}

async function cfGetStatus(transferId: string) {
  const r = await fetch(`${CF_BASE}/transfers?transfer_id=${encodeURIComponent(transferId)}`, { headers: await cfHeaders() });
  const body = await r.json().catch(() => ({}));
  return { http: r.status, body };
}

async function refreshPayout(svc: any, payout: any) {
  const tid = transferIdOf(payout.id);
  const { http, body } = await cfGetStatus(tid);
  if (http === 404) {
    // Cashfree never received it (we failed before/at the call) -> release the claims
    const r = await svc.rpc("nx_payout_settle", { p_payout_id: payout.id, p_status: "FAILED", p_provider_id: null, p_utr: null, p_error: "The gateway has no record of this transfer; claims released for a fresh attempt." });
    return { payout_id: payout.id, status: "FAILED", note: "not found at gateway", settle: r.data };
  }
  if (http >= 500 || http === 0) return { payout_id: payout.id, status: payout.status, note: "Gateway unavailable (HTTP " + http + "), try again later" };
  if (http >= 400) return { payout_id: payout.id, status: payout.status, note: "Gateway error: " + (body?.message || body?.code || http) };
  const m = mapTransfer(body);
  const r = await svc.rpc("nx_payout_settle", { p_payout_id: payout.id, p_status: m.status, p_provider_id: body?.cf_transfer_id ? String(body.cf_transfer_id) : null, p_utr: body?.transfer_utr || null, p_error: m.status === "PAID" ? null : m.note });
  return { payout_id: payout.id, status: m.status, note: m.note, utr: body?.transfer_utr || null, settle: r.data };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  const auth = req.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) return json({ error: "Not signed in" }, 401);
  let input: any = {};
  try { input = await req.json(); } catch (_) { /* empty body */ }
  const action = String(input.action || "pay");

  const missing = cfConfigured();
  const svc = serviceClient();

  // ---- current egress IP (to whitelist in the Cashfree TEST dashboard while Public Key 2FA is being enabled) ----
  if (action === "myip") {
    const me = callerClient(auth);
    const { data: isAdmin } = await me.rpc("nx_is_admin_user");
    if (!isAdmin) return json({ error: "You are not allowed to do this." }, 403);
    try {
      const r = await fetch("https://api.ipify.org?format=json");
      const j = await r.json();
      return json({ ok: true, ip: j.ip, env: CF_ENV, note: "This address can change between calls; add it in Cashfree Test > Two-Factor Authentication > Add IP Address and pay right away." });
    } catch (e) { return json({ error: "Could not determine the server address: " + String(e).slice(0, 120) }, 502); }
  }

  // ---- refresh one / all pending payouts ----
  if (action === "status" || action === "sync") {
    if (missing) return json({ error: missing }, 400);
    // only admins may trigger a sync: nx_is_admin_user through the caller's JWT
    const me = callerClient(auth);
    const { data: isAdmin } = await me.rpc("nx_is_admin_user");
    if (!isAdmin) return json({ error: "You are not allowed to do this." }, 403);
    let q = svc.from("expense_payouts").select("id,status").in("status", ["PROCESSING", "PENDING"]).order("id");
    if (action === "status") q = q.eq("id", Number(input.payout_id));
    const { data: rows, error } = await q;
    if (error) return json({ error: error.message }, 500);
    const out = [];
    for (const p of rows || []) out.push(await refreshPayout(svc, p));
    return json({ ok: true, env: CF_ENV, results: out });
  }

  // ---- pay ----
  const code = String(input.employee_code || "").trim().toUpperCase();
  if (!code) return json({ error: "employee_code is required" }, 400);
  if (missing) return json({ error: missing }, 400);

  const me = callerClient(auth);
  const wantMode = String(input.mode || "AUTO").toUpperCase() === "AMAZONPAY" ? "AMAZONPAY" : "AUTO";
  const { data: begin, error: bErr } = await me.rpc("nx_payout_begin", { p_code: code, p_mode: wantMode });
  if (bErr) return json({ error: bErr.message }, 400);
  if (!begin || begin.error) return json({ error: begin?.error || "Could not start the payment" }, 400);

  const payoutId = Number(begin.payout_id);
  const transferId = transferIdOf(payoutId);
  const benName = clean(begin.employee_name || code, /[^A-Za-z ]/g, 100) || "Employee";
  const remarks = clean(`Expense reimbursement ${begin.claim_count} claim payout ${payoutId}`, /[^A-Za-z0-9 ]/g, 70);
  const isWallet = begin.mode === "AMAZONPAY";
  const instrument: Record<string, string> = isWallet
    ? {}
    : (begin.mode === "UPI"
        ? { vpa: begin.upi_id }
        : { bank_account_number: begin.account_no, bank_ifsc: begin.ifsc });

  // The partner bank rejects transfers with inline payee details (BENE_NOT_REGISTERED),
  // so the beneficiary is registered first. The id is derived from the payment details:
  // if the employee's account/UPI changes, a new id is registered automatically.
  // Wallet (Amazon Pay) payees are identified by the phone number.
  const instKey = isWallet ? ("a|" + begin.phone)
    : begin.mode === "UPI" ? ("u|" + begin.upi_id)
    : ("b|" + begin.account_no + "|" + begin.ifsc);
  const beneId = ("NXB_" + code + "_" + (await sha10(instKey))).toUpperCase();
  const benePayload: Record<string, unknown> = { beneficiary_id: beneId, beneficiary_name: benName };
  if (!isWallet) benePayload.beneficiary_instrument_details = instrument;
  if (isWallet || begin.phone) benePayload.beneficiary_contact_details = { beneficiary_phone: begin.phone };
  let bHttp = 0; let bRes: any = {};
  try {
    const br = await fetch(`${CF_BASE}/beneficiary`, {
      method: "POST",
      headers: await cfHeaders(),
      body: JSON.stringify(benePayload),
    });
    bHttp = br.status; bRes = await br.json().catch(() => ({}));
  } catch (e) {
    await svc.rpc("nx_payout_settle", { p_payout_id: payoutId, p_status: "FAILED", p_provider_id: null, p_utr: null, p_error: "Could not reach the gateway to register the payee: " + String(e).slice(0, 150) });
    return json({ ok: false, payout_id: payoutId, status: "FAILED", error: "Could not reach the gateway to register the payee. Try again in a minute." }, 502);
  }
  console.log("beneficiary create", JSON.stringify({ id: beneId, http: bHttp, body: JSON.stringify(bRes).slice(0, 250) }));
  const beneCreated = bHttp >= 200 && bHttp < 300;
  const beneOk = beneCreated || bHttp === 409
    || /ALREADY/i.test(String(bRes?.code || "")) || /already exist/i.test(String(bRes?.message || ""));
  if (!beneOk) {
    const bmsg = String(bRes?.message || bRes?.code || ("HTTP " + bHttp)).slice(0, 250);
    await svc.rpc("nx_payout_settle", { p_payout_id: payoutId, p_status: "FAILED", p_provider_id: null, p_utr: null, p_error: "Payee registration failed: " + bmsg });
    return json({ ok: false, payout_id: payoutId, status: "FAILED", error: "Payee registration failed: " + bmsg }, 400);
  }
  // a freshly registered payee can take a moment to become visible to the transfer API
  if (beneCreated) await new Promise((r) => setTimeout(r, 2000));

  const body = {
    transfer_id: transferId,
    transfer_amount: Number(Number(begin.amount).toFixed(2)),
    transfer_currency: "INR",
    transfer_mode: isWallet ? "amazonpay" : (begin.mode === "UPI" ? "upi" : "imps"),
    transfer_remarks: remarks,
    beneficiary_details: { beneficiary_id: beneId },
  };

  await svc.rpc("nx_payout_settle", { p_payout_id: payoutId, p_status: "PROCESSING", p_provider_id: null, p_utr: null, p_error: null });

  let http = 0; let res: any = {};
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await fetch(`${CF_BASE}/transfers`, { method: "POST", headers: await cfHeaders(), body: JSON.stringify(body) });
      http = r.status; res = await r.json().catch(() => ({}));
      // propagation: the payee was registered a moment ago and the transfer API has not seen it yet
      if (http >= 400 && http !== 409 && /beneficiary id does not exist/i.test(String(res?.message || ""))) {
        console.log("transfer retry: beneficiary not visible yet, attempt " + (attempt + 1));
        await new Promise((rs) => setTimeout(rs, 2500));
        continue;
      }
      break;
    }
  } catch (e) {
    // network failure: do not retry blindly (the transfer may have gone through) — leave PROCESSING, status check will settle it
    await svc.from("expense_payouts").update({ error_text: "Network error while calling the gateway: " + String(e).slice(0, 200), updated_at: new Date().toISOString() }).eq("id", payoutId);
    return json({ ok: false, payout_id: payoutId, status: "PROCESSING", error: "Could not reach the gateway. Use 'Refresh status' before trying again — the transfer may still have gone through." }, 502);
  }

  if (http >= 500) {
    await svc.from("expense_payouts").update({ error_text: "Gateway returned HTTP " + http + " — status unknown, refresh later", updated_at: new Date().toISOString() }).eq("id", payoutId);
    return json({ ok: false, payout_id: payoutId, status: "PROCESSING", error: "The gateway returned a server error (HTTP " + http + "). Do not pay again — use 'Refresh status' first." }, 502);
  }
  if (http >= 400) {
    // 409 = transfer_id already exists (a retry): read the real status instead of failing
    if (http === 409) {
      const r = await refreshPayout(svc, { id: payoutId, status: "PROCESSING" });
      return json({ ok: r.status !== "FAILED", payout_id: payoutId, ...r });
    }
    const msg = String(res?.message || res?.code || ("HTTP " + http)).slice(0, 300);
    await svc.rpc("nx_payout_settle", { p_payout_id: payoutId, p_status: "FAILED", p_provider_id: null, p_utr: null, p_error: "Gateway rejected the request: " + msg });
    return json({ ok: false, payout_id: payoutId, status: "FAILED", error: "Gateway rejected the request: " + msg }, 400);
  }

  const m = mapTransfer(res);
  await svc.rpc("nx_payout_settle", { p_payout_id: payoutId, p_status: m.status, p_provider_id: res?.cf_transfer_id ? String(res.cf_transfer_id) : null, p_utr: res?.transfer_utr || null, p_error: m.status === "PAID" ? null : m.note });
  return json({ ok: m.status !== "FAILED" && m.status !== "REVERSED", payout_id: payoutId, status: m.status, note: m.note, utr: res?.transfer_utr || null, cf_transfer_id: res?.cf_transfer_id || null, amount: begin.amount, payee: begin.payee_masked, mode: begin.mode, env: CF_ENV, warn: begin.warn || null });
});

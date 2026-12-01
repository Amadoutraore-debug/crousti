// DORÉ Chicken : API sur Cloudflare Workers + base D1.
// Remplace Supabase : commandes, suivi, page cuisine (connexion + commandes) et paiement SasPay.
//
// Public :
//   GET  /api/products                 carte (prix serveur)
//   POST /api/orders                   passer une commande → {numero,total}
//   GET  /api/track/:numero            état d'une commande (aucune donnée personnelle)
//   POST /api/pay/start {numero,email?} → {checkout_url}   (SasPay, montant relu en base)
//   POST /api/pay/check {numero}        → {payment_status}
//   POST /api/saspay/webhook           webhook SasPay signé
// Cuisine (Authorization: Bearer <jeton>) :
//   POST /api/staff/login {email,password} → {token,email}
//   GET  /api/staff/me   POST /api/staff/logout   POST /api/staff/password {password}
//   GET  /api/staff/orders?since=ISO | ?from=ISO
//   POST /api/staff/orders/:id/status {status}

const MODES = ["sur_place", "livraison", "emporter"];
const STATUSES = ["nouvelle", "preparation", "prete", "terminee", "annulee"];
const DELIVERY_FEE = 1000;
const SESSION_DAYS = 30;
const PBKDF2_ITER = 100000;

const nowIso = () => new Date().toISOString();
const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const clean = (v, max) => { const s = String(v ?? "").trim().slice(0, max); return s || null; };

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

// ---------- CORS / réponses ----------
function corsHeaders(req, env) {
  const origin = req.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const h = { "Access-Control-Allow-Headers": "content-type, authorization", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", Vary: "Origin" };
  if (allowed.includes(origin)) h["Access-Control-Allow-Origin"] = origin;
  return h;
}
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });

function rowOut(o) {
  if (!o) return o;
  return { ...o, items: typeof o.items === "string" ? JSON.parse(o.items) : o.items };
}

// ---------- Commandes ----------
async function placeOrder(env, p) {
  const mode = p?.mode;
  if (!MODES.includes(mode)) throw new HttpError(400, "Mode invalide");
  const name = clean(p.name, 80), table = clean(p.table, 10), phone = clean(p.phone, 30);
  const address = clean(p.address, 200), note = clean(p.note, 300);
  if (!name) throw new HttpError(400, "Nom obligatoire");
  if (mode === "sur_place" && !table) throw new HttpError(400, "Numéro de table obligatoire");
  if (mode !== "sur_place" && !phone) throw new HttpError(400, "Téléphone obligatoire");
  if (mode === "livraison" && !address) throw new HttpError(400, "Adresse obligatoire");
  if (!Array.isArray(p.items) || !p.items.length) throw new HttpError(400, "Panier vide");
  if (p.items.length > 40) throw new HttpError(400, "Trop d'articles");

  const { results } = await env.DB.prepare("SELECT id, name, price FROM products WHERE active = 1").all();
  const catalog = new Map(results.map((r) => [r.id, r]));
  const items = [];
  let sub = 0;
  for (const it of p.items) {
    const q = Math.min(Math.max(parseInt(it?.qty, 10) || 0, 0), 50);
    const pr = catalog.get(String(it?.id));
    if (!pr || !q) throw new HttpError(400, "Article invalide");
    sub += pr.price * q;
    items.push({ id: pr.id, name: pr.name, price: pr.price, qty: q });
  }
  const del = mode === "livraison" ? DELIVERY_FEE : 0;
  const ins = await env.DB.prepare(
    `INSERT INTO orders (mode, table_no, client_name, phone, address, note, items, subtotal, delivery, total)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`
  ).bind(mode, mode === "sur_place" ? table : null, name, mode === "sur_place" ? null : phone,
         mode === "livraison" ? address : null, note, JSON.stringify(items), sub, del, sub + del).first();
  const numero = "DC-" + String(ins.id).padStart(5, "0");
  await env.DB.prepare("UPDATE orders SET numero = ? WHERE id = ?").bind(numero, ins.id).run();
  return { numero, total: sub + del };
}

async function track(env, numero) {
  return await env.DB.prepare(
    `SELECT numero, status, mode, table_no, created_at, total, pay_method, payment_status
     FROM orders WHERE numero = ?`
  ).bind(String(numero).trim().toUpperCase()).first();
}

// ---------- Mots de passe et sessions ----------
async function pbkdf2(password, salt, iter) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  return crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: iter }, key, 256);
}
async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2$${PBKDF2_ITER}$${b64(salt)}$${b64(await pbkdf2(password, salt, PBKDF2_ITER))}`;
}
async function checkPassword(password, stored) {
  const [kind, iter, salt, hash] = String(stored).split("$");
  if (kind !== "pbkdf2") return false;
  const got = b64(await pbkdf2(password, unb64(salt), Number(iter)));
  return safeEqual(got, hash);
}
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
const sha256 = async (s) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));

async function rateLimitLogin(env, ip) {
  const row = await env.DB.prepare("SELECT count, window_start FROM login_attempts WHERE ip = ?").bind(ip).first();
  const fresh = !row || Date.now() - Date.parse(row.window_start) > 15 * 60 * 1000;
  if (!fresh && row.count >= 10) throw new HttpError(429, "Trop de tentatives. Réessayez dans 15 minutes.");
  await env.DB.prepare(
    `INSERT INTO login_attempts (ip, count, window_start) VALUES (?, 1, ?)
     ON CONFLICT (ip) DO UPDATE SET count = CASE WHEN ? THEN 1 ELSE count + 1 END,
                                    window_start = CASE WHEN ? THEN excluded.window_start ELSE window_start END`
  ).bind(ip, nowIso(), fresh ? 1 : 0, fresh ? 1 : 0).run();
}

async function login(env, req, body) {
  const ip = req.headers.get("CF-Connecting-IP") || "local";
  await rateLimitLogin(env, ip);
  const email = String(body?.email || "").trim().toLowerCase();
  const staff = await env.DB.prepare("SELECT email, pw_hash FROM staff WHERE email = ?").bind(email).first();
  if (!staff || !(await checkPassword(String(body?.password || ""), staff.pw_hash))) {
    throw new HttpError(401, "E-mail ou mot de passe incorrect.");
  }
  await env.DB.prepare("DELETE FROM login_attempts WHERE ip = ?").bind(ip).run();
  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  const exp = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(nowIso()),
    env.DB.prepare("INSERT INTO sessions (token_hash, email, expires_at) VALUES (?, ?, ?)").bind(await sha256(token), email, exp),
  ]);
  return { token, email };
}

async function requireStaff(env, req) {
  const m = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.get("Authorization") || "");
  if (!m) throw new HttpError(401, "Connexion requise");
  const th = await sha256(m[1]);
  const s = await env.DB.prepare(
    `SELECT s.email FROM sessions s JOIN staff st ON st.email = s.email
     WHERE s.token_hash = ? AND s.expires_at > ?`
  ).bind(th, nowIso()).first();
  if (!s) throw new HttpError(401, "Session expirée, reconnectez-vous.");
  return { email: s.email, tokenHash: th };
}

// ---------- Paiement SasPay ----------
async function saspay(env, path, init = {}) {
  const key = String(env.SASPAY_API_KEY || "").trim(); // tolère un espace ou retour à la ligne collé avec la clé
  if (!key) throw new HttpError(503, "Paiement en ligne pas encore configuré.");
  const base = (env.SASPAY_API_BASE || "https://sandbox-api.saspay.me/api/v1").replace(/\/$/, "");
  const r = await fetch(base + path, {
    ...init,
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...(init.headers || {}) },
  });
  const j = await r.json().catch(() => null);
  if (!r.ok) {
    // Diagnostic sans révéler la clé : seulement son type et sa longueur
    if (r.status === 401) console.error("Clé SasPay refusée", { type: (/^sk_(test|live)_/.exec(key) || ["inconnu"])[0], longueur: key.length, base });
    console.error("SasPay", path, r.status, JSON.stringify(j));
    throw new HttpError(502, "Paiement indisponible pour le moment, réessayez ou payez à la caisse.");
  }
  return j && typeof j === "object" && "success" in j && "data" in j ? j.data : j;
}

// En sandbox, aucun argent réel : la cuisine doit le voir (payment_tx_id préfixé « sbx: »).
const isSandbox = (env) => /sandbox/.test(env.SASPAY_API_BASE || "https://sandbox-api.saspay.me");
const PAY_COLS ="id, numero, status, client_name, total, customer_email, payment_status, payment_session_id";
async function orderForPay(env, numero) {
  const n = String(numero || "").trim().toUpperCase();
  if (!/^DC-\d{5,}$/.test(n)) return null;
  return await env.DB.prepare(`SELECT ${PAY_COLS} FROM orders WHERE numero = ?`).bind(n).first();
}

// Revérifie chez SasPay et met la commande à jour. Idempotent.
async function reconcile(env, o) {
  if (!o.payment_session_id || o.payment_status === "paye") return o.payment_status;
  const s = await saspay(env, `/checkout-sessions/${o.payment_session_id}/status/`);
  if (s.status === "PAID" && s.transaction_status === "SUCCESS" && s.transaction_id) {
    const v = await saspay(env, `/payments/${s.transaction_id}/verify/`);
    if (v.status !== "SUCCESS") return o.payment_status;
    if (Number(v.requested_amount ?? v.amount ?? 0) < o.total) {
      console.error("Montant insuffisant", o.numero, v.requested_amount, o.total);
      return o.payment_status;
    }
    await env.DB.prepare(
      `UPDATE orders SET payment_status = 'paye', payment_tx_id = ?, paid_net = ?, paid_at = ?, updated_at = ?
       WHERE id = ? AND payment_status <> 'paye'`
    ).bind((isSandbox(env) ? "sbx:" : "") + String(s.transaction_id), Math.round(Number(v.net_amount ?? o.total)), nowIso(), nowIso(), o.id).run();
    return "paye";
  }
  if (s.transaction_status === "FAILED" && o.payment_status === "en_attente") {
    await env.DB.prepare("UPDATE orders SET payment_status = 'echoue', updated_at = ? WHERE id = ? AND payment_status = 'en_attente'")
      .bind(nowIso(), o.id).run();
    return "echoue";
  }
  return o.payment_status;
}

async function payStart(env, body) {
  const o = await orderForPay(env, body?.numero);
  if (!o) throw new HttpError(404, "Commande introuvable");
  if (o.status === "annulee") throw new HttpError(409, "Cette commande a été annulée");
  if ((await reconcile(env, o)) === "paye") return { payment_status: "paye" };
  const email = String(body?.email || o.customer_email || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 120) throw new HttpError(400, "Adresse e-mail invalide");
  const site = (env.SITE_URL || "").replace(/\/$/, "");
  const session = await saspay(env, "/checkout-sessions/", {
    method: "POST",
    body: JSON.stringify({
      amount: `${o.total}.00`, currency: "XOF", country: "CI",
      description: `DORÉ Chicken – commande ${o.numero}`,
      customer_email: email, customer_name: o.client_name,
      return_url: `${site}/?paye=${encodeURIComponent(o.numero)}`,
      metadata: { numero: o.numero },
    }),
  });
  if (!session?.checkout_url || !session?.id) throw new HttpError(502, "Réponse SasPay inattendue");
  await env.DB.prepare(
    `UPDATE orders SET pay_method = 'en_ligne', customer_email = ?, payment_status = 'en_attente',
       payment_session_id = ?, updated_at = ? WHERE id = ?`
  ).bind(email, String(session.id), nowIso(), o.id).run();
  return { checkout_url: session.checkout_url };
}

async function payCheck(env, body) {
  const o = await orderForPay(env, body?.numero);
  if (!o) throw new HttpError(404, "Commande introuvable");
  return { payment_status: await reconcile(env, o) };
}

async function hmacHex(secret, msg) {
  const k = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", k, enc.encode(msg)));
}

async function webhook(env, req, ctx) {
  const raw = await req.text(); // corps BRUT : la signature est calculée dessus
  const sig = (req.headers.get("X-Webhook-Signature") || "").toLowerCase();
  const ts = req.headers.get("X-Webhook-Timestamp") || "0";
  const secret = String(env.SASPAY_WEBHOOK_SECRET || "").trim(); // tolère un espace ou retour à la ligne collé
  if (!secret) throw new HttpError(503, "Webhook non configuré");
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) {
    console.error("Webhook refusé : horodatage", { ts, ecart_s: Math.round(Date.now() / 1000 - Number(ts)) });
    throw new HttpError(403, "Horodatage hors tolérance");
  }
  if (!safeEqual(await hmacHex(secret, `${ts}.${raw}`), sig)) {
    // Diagnostic sans révéler le secret
    console.error("Webhook refusé : signature", { longueur_secret: secret.length, longueur_signature: sig.length });
    throw new HttpError(403, "Signature invalide");
  }
  let event = null;
  try { event = JSON.parse(raw)?.event; } catch {}
  if (event === "transaction.success" || event === "transaction.failed") {
    // Le webhook ne cite pas la session : on revérifie les commandes en attente (en tâche de fond).
    ctx.waitUntil(reconcilePending(env));
  }
  return { ok: true };
}

// Revérifie chez SasPay les paiements en attente des dernières 48 h.
// Lancé toutes les 5 minutes par Cloudflare (cron) : couvre le client qui ferme la page avant de revenir.
async function reconcilePending(env) {
  if (!String(env.SASPAY_API_KEY || "").trim()) return;
  const since = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT ${PAY_COLS} FROM orders WHERE payment_status IN ('en_attente','echoue') AND payment_session_id IS NOT NULL
       AND created_at >= ? ORDER BY created_at DESC LIMIT 30`
  ).bind(since).all();
  for (const o of results) { try { await reconcile(env, o); } catch (e) { console.error("reconcile", o.numero, e); } }
}

// ---------- Routeur ----------
async function route(req, env, ctx) {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "");
  const body = req.method === "POST" && path !== "/api/saspay/webhook" ? await req.json().catch(() => ({})) : null;

  if (req.method === "GET" && path === "/api/products") {
    const { results } = await env.DB.prepare("SELECT id, name, price FROM products WHERE active = 1").all();
    return results;
  }
  if (req.method === "POST" && path === "/api/orders") return placeOrder(env, body);
  let m;
  if (req.method === "GET" && (m = /^\/api\/track\/([A-Za-z0-9-]{1,20})$/.exec(path))) return track(env, m[1]);
  if (req.method === "POST" && path === "/api/pay/start") return payStart(env, body);
  if (req.method === "POST" && path === "/api/pay/check") return payCheck(env, body);
  if (req.method === "POST" && path === "/api/saspay/webhook") return webhook(env, req, ctx);

  if (req.method === "POST" && path === "/api/staff/login") return login(env, req, body);
  if (path.startsWith("/api/staff/")) {
    const me = await requireStaff(env, req);
    if (req.method === "GET" && path === "/api/staff/me") return { email: me.email };
    if (req.method === "POST" && path === "/api/staff/logout") {
      await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(me.tokenHash).run();
      return { ok: true };
    }
    if (req.method === "POST" && path === "/api/staff/password") {
      const pw = String(body?.password || "");
      if (pw.length < 8 || pw.length > 200) throw new HttpError(400, "8 caractères minimum.");
      await env.DB.batch([
        env.DB.prepare("UPDATE staff SET pw_hash = ? WHERE email = ?").bind(await hashPassword(pw), me.email),
        env.DB.prepare("DELETE FROM sessions WHERE email = ?").bind(me.email),
      ]);
      return { ok: true };
    }
    if (req.method === "GET" && path === "/api/staff/orders") {
      const since = url.searchParams.get("since"), from = url.searchParams.get("from");
      const syncedAt = nowIso(); // pris AVANT la requête : aucune mise à jour ne peut passer entre deux vérifications
      const q = since
        ? env.DB.prepare("SELECT * FROM orders WHERE updated_at >= ? ORDER BY created_at").bind(since)
        : env.DB.prepare("SELECT * FROM orders WHERE created_at >= ? ORDER BY created_at").bind(from || new Date(Date.now() - 2 * 86400000).toISOString());
      const { results } = await q.all();
      return { orders: results.map(rowOut), now: syncedAt };
    }
    if (req.method === "POST" && (m = /^\/api\/staff\/orders\/(\d+)\/status$/.exec(path))) {
      const status = body?.status;
      if (!STATUSES.includes(status)) throw new HttpError(400, "Statut invalide");
      const row = await env.DB.prepare("UPDATE orders SET status = ?, updated_at = ? WHERE id = ? RETURNING *")
        .bind(status, nowIso(), Number(m[1])).first();
      if (!row) throw new HttpError(404, "Commande introuvable");
      return rowOut(row);
    }
  }
  throw new HttpError(404, "Introuvable");
}

export default {
  async fetch(req, env, ctx) {
    const cors = corsHeaders(req, env);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    let res;
    try {
      res = json(await route(req, env, ctx));
    } catch (e) {
      if (!(e instanceof HttpError)) console.error(e);
      res = json({ error: e instanceof HttpError ? e.message : "Erreur serveur" }, e instanceof HttpError ? e.status : 500);
    }
    for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
    return res;
  },
  // Toutes les 5 minutes : revérification des paiements en attente (remplace le webhook).
  async scheduled(event, env, ctx) {
    ctx.waitUntil(reconcilePending(env));
  },
};

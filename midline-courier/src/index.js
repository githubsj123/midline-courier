/**
 * Midline Courier — single-file Cloudflare Worker
 * Pre-booked LWB High-Top Courier & Man & Van — Wolverhampton, West Midlands, UK-wide.
 *
 * Routes:
 *   GET  /            -> marketing + instant quote page with live route map
 *   GET  /robots.txt
 *   GET  /sitemap.xml
 *   POST /api/route   -> { from, to } -> { miles, minutes, collectionMiles, collectionFee, geometry }
 *   POST /api/quote   -> multipart/form-data -> emails the quote request via Resend
 *   *                 -> 404
 *
 * Secrets: ORS_API_KEY, RESEND_API_KEY, QUOTE_FROM_EMAIL, QUOTE_TO_EMAIL
 *
 * NOTE ON THE INLINE CLIENT SCRIPT: it lives inside a template literal, so any
 * backslash escape (\n, \d, \s) is consumed by the Worker before the browser sees
 * it. The client script therefore contains no backslashes at all — use
 * String.fromCharCode(10), [0-9], and literal characters instead.
 */

const WORKER_CONFIG = {
  basePostcode: "WV1 1AA",
  freeCollectionRadiusMiles: 25,
  deadheadRatePerMile: 1.3,
  minimumCharge: 75,
  calloutFee: 15,
  perMileRate: 1.8,
  loadingAddOns: { kerbside: 0, driverHelps: 35, twoPersonCrew: 85 },
  londonCongestionCharge: 18,
  freeWaitingMinutes: 30,
  waitingRatePerHour: 25,
  extraDropFee: 20,
  defaultLeadHours: 48,
  phoneDisplay: "07827 904521",
  whatsappDigits: "447827904521",
  email: "quotes@midlinecourier.co.uk",
};

const SITE_URL = "https://midlinecourier.co.uk";
const MPM = 1609.344;
const ORS_URL = "https://api.heigit.org/openrouteservice/v2/directions/driving-car/json";

/* ----------------------------- helpers ---------------------------- */

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function clean(pc) {
  return String(pc || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
}

async function geocode(pc) {
  const c = clean(pc);
  if (!c) throw new Error("A postcode is required.");
  const r = await fetch("https://api.postcodes.io/postcodes/" + encodeURIComponent(c), {
    headers: { accept: "application/json" },
  });
  if (!r.ok) throw new Error("We could not find the postcode " + String(pc).trim() + ".");
  const d = await r.json();
  const x = d && d.result;
  if (!x || typeof x.longitude !== "number" || typeof x.latitude !== "number") {
    throw new Error("We could not find the postcode " + String(pc).trim() + ".");
  }
  return [x.longitude, x.latitude];
}

async function drive(coords, env) {
  if (!env.ORS_API_KEY) throw new Error("Routing is not configured on this Worker.");
  const r = await fetch(ORS_URL, {
    method: "POST",
    headers: {
      Authorization: String(env.ORS_API_KEY || "").trim(),
      "Content-Type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({ coordinates: coords }),
  });
  if (!r.ok) {
    let detail = "";
    try {
      detail = await r.text();
    } catch {
      detail = "";
    }
    throw new Error("ORS " + r.status + ": " + detail.slice(0, 160));
  }
  const d = await r.json();
  const route = d && d.routes && d.routes[0];
  const feat = d && d.features && d.features[0];
  const s = (route && route.summary) || (feat && feat.properties && feat.properties.summary);
  if (!s || typeof s.distance !== "number") throw new Error("ORS returned no route summary.");

  let geom = [];
  if (route && route.geometry) {
    if (typeof route.geometry === "string") {
      geom = decodePolyline(route.geometry);
    } else if (Array.isArray(route.geometry)) {
      geom = route.geometry.map((pt) => (Array.isArray(pt) ? [pt[1], pt[0]] : pt));
    }
  } else if (feat && feat.geometry && feat.geometry.coordinates) {
    geom = feat.geometry.coordinates.map((pt) => [pt[1], pt[0]]);
  }

  return {
    miles: s.distance / MPM,
    minutes: (s.duration || 0) / 60,
    geometry: geom,
  };
}

/** Decode an ORS encoded polyline into [[lat, lng], ...] for Leaflet. */
function decodePolyline(str) {
  const out = [];
  if (!str) return out;
  let i = 0;
  let lat = 0;
  let lng = 0;
  while (i < str.length) {
    let b;
    let shift = 0;
    let result = 0;
    do {
      b = str.charCodeAt(i++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    lat += result & 1 ? ~(result >> 1) : result >> 1;
    shift = 0;
    result = 0;
    do {
      b = str.charCodeAt(i++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    lng += result & 1 ? ~(result >> 1) : result >> 1;
    out.push([lat / 1e5, lng / 1e5]);
  }
  return out;
}

/* --------------------------- POST /api/route ---------------------- */

async function handleRoute(request, env) {
  let p;
  try {
    p = await request.json();
  } catch {
    return json({ error: "Expected a JSON body with { from, to }." }, 400);
  }
  const from = p && p.from;
  const to = p && p.to;
  if (!clean(from) || !clean(to)) {
    return json({ error: "Both a collection and a delivery postcode are required." }, 400);
  }

  try {
    const pair = await Promise.all([geocode(WORKER_CONFIG.basePostcode), geocode(from)]);
    const dest = await geocode(to);
    const both = await Promise.all([drive([pair[0], pair[1]], env), drive([pair[1], dest], env)]);

    const cm = both[0].miles;
    const fee = Math.max(0, cm - WORKER_CONFIG.freeCollectionRadiusMiles) * WORKER_CONFIG.deadheadRatePerMile;

    return json({
      miles: Math.round(both[1].miles * 10) / 10,
      minutes: Math.round(both[1].minutes),
      collectionMiles: Math.round(cm * 10) / 10,
      collectionFee: Math.round(fee * 100) / 100,
      geometry: both[1].geometry,
      collectionPoint: [pair[1][1], pair[1][0]],
      deliveryPoint: [dest[1], dest[0]],
    });
  } catch (e) {
    return json({ error: e.message || "Route calculation failed." }, 502);
  }
}

/* --------------------------- POST /api/quote ---------------------- */

async function handleQuote(request, env) {
  if (!env.RESEND_API_KEY || !env.QUOTE_FROM_EMAIL || !env.QUOTE_TO_EMAIL) {
    return json({ error: "Quote email delivery is not configured on this Worker." }, 500);
  }

  let form;
  try {
    form = await request.formData();
  } catch {
    return json({ error: "Expected multipart/form-data." }, 400);
  }

  const f = (k) => {
    const v = form.get(k);
    return typeof v === "string" ? v.trim() : "";
  };

  const name = f("name");
  const phone = f("phone");
  const collection = f("collection");
  const delivery = f("delivery");

  const missing = [];
  if (!name) missing.push("name");
  if (!phone) missing.push("phone number");
  if (!clean(collection)) missing.push("collection postcode");
  if (!clean(delivery)) missing.push("delivery postcode");
  if (missing.length) {
    return json({ error: "Please provide your " + missing.join(", ") + "." }, 400);
  }
  if (clean(phone).length < 10) {
    return json({ error: "Please enter a valid UK phone number." }, 400);
  }

  const subject = "Quote request — " + collection + " to " + delivery;
  const text = [
    "New quote request from the Midline Courier website.",
    "",
    "Name: " + name,
    "Phone: " + phone,
    "Email: " + (f("email") || "not supplied"),
    "",
    "COLLECTION",
    "  Address: " + (f("collectionLine") || "not supplied"),
    "  Postcode: " + collection,
    "  Town: " + (f("collectionTown") || "not supplied"),
    "",
    "DELIVERY",
    "  Address: " + (f("deliveryLine") || "not supplied"),
    "  Postcode: " + delivery,
    "  Town: " + (f("deliveryTown") || "not supplied"),
    "",
    "Preferred date: " + (f("preferredDate") || "not supplied"),
    "Preferred time: " + (f("preferredTime") || "not supplied"),
    "Job type: " + (f("jobType") || "not supplied"),
    "Loading help: " + (f("loading") || "not supplied"),
    "Extra drops: " + (f("extraDrops") || "0"),
    "Congestion Charge: " + (f("congestion") || "no"),
    "",
    "Road miles: " + (f("miles") || "not calculated"),
    "Drive time (minutes): " + (f("minutes") || "not calculated"),
    "Collection positioning: " + (f("collectionMiles") || "0") + " mi / " + (f("collectionFee") || "£0"),
    "Indicative estimate: " + (f("estimate") || "not calculated"),
    "",
    "Notes:",
    f("notes") || "(none)",
    "",
    "Sent from midlinecourier.co.uk",
  ].join("\n");

  let r;
  try {
    r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + env.RESEND_API_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: env.QUOTE_FROM_EMAIL,
        to: [env.QUOTE_TO_EMAIL],
        reply_to: f("email") || undefined,
        subject,
        text,
      }),
    });
  } catch {
    return json({ error: "We could not reach the email service. Please use WhatsApp instead." }, 502);
  }

  if (!r.ok) {
    let d = "";
    try {
      d = await r.text();
    } catch {
      d = "";
    }
    return json({ error: "Resend " + r.status + ": " + d.slice(0, 160) }, 502);
  }

  return json({ ok: true });
}

/* ------------------------------- page ----------------------------- */

async function handleAddress(request, env) {
  const url = new URL(request.url);
  const pc = clean(url.searchParams.get("postcode") || "");
  if (!pc) return json({ error: "A postcode is required." }, 400);
  if (!env.ADDRESS_API_KEY) return json({ addresses: [], configured: false });

  const key = encodeURIComponent(String(env.ADDRESS_API_KEY).trim());
  const spaced = pc.length > 3 ? pc.slice(0, pc.length - 3) + " " + pc.slice(-3) : pc;
  const candidates = [
    "https://api.ideal-postcodes.co.uk/v1/postcodes/" + encodeURIComponent(spaced) + "?api_key=" + key
  ];

  let r = null;
  let lastErr = "";
  for (const candidate of candidates) {
    try {
      const attempt = await fetch(candidate, { headers: { accept: "application/json" } });
      if (attempt.ok) { r = attempt; break; }
      let d = "";
      try { d = await attempt.text(); } catch { d = ""; }
      lastErr = attempt.status + " on " + candidate.split("?")[0].replace("https://api.getaddress.io", "") + " — " + d.slice(0, 120);
    } catch (e) {
      lastErr = "network error: " + String(e.message || e).slice(0, 100);
    }
  }

  if (!r) return json({ error: "Address lookup failed — " + lastErr }, 502);

  const data = await r.json();
  const list = (data.result || []).map((a) => ({
    line: [a.line_1, a.line_2, a.line_3, a.line_4].filter(Boolean).join(", "),
    town: a.post_town || "",
    postcode: a.postcode || ""
  })).filter((a) => a.line);

  return json({ addresses: list, configured: true });
}

/* --------------------------- bookings ---------------------------- */

const DEPOSIT_PERCENT = 25;
const VAT_REGISTERED = false;
const VAT_RATE = 0.2;
const BANK = { bank: "Lloyds", name: "Sanjay Mander", sort: "77-33-02", account: "63037268" };

function money2(pence) { return "£" + (Math.round(pence) / 100).toFixed(2); }

function newRef() {
  return "MC-" + Date.now().toString(36).toUpperCase() + Math.random().toString(36).slice(2, 5).toUpperCase();
}

async function saveBooking(env, b) { await env.BOOKINGS.put("booking:" + b.ref, JSON.stringify(b)); }

async function loadBooking(env, ref) {
  if (!ref) return null;
  const raw = await env.BOOKINGS.get("booking:" + ref);
  return raw ? JSON.parse(raw) : null;
}

async function listBookings(env) {
  const list = await env.BOOKINGS.list({ prefix: "booking:", limit: 200 });
  const out = [];
  for (const k of list.keys) {
    const raw = await env.BOOKINGS.get(k.name);
    if (raw) out.push(JSON.parse(raw));
  }
  out.sort((a, b) => (a.created < b.created ? 1 : -1));
  return out;
}

function invoiceText(b, kind) {
  const total = b.totalPence;
  const paid = b.paidPence || 0;
  const balance = total - paid;
  const vat = VAT_REGISTERED ? Math.round(total - total / (1 + VAT_RATE)) : 0;
  const net = total - vat;
  const L = [];
  L.push("MIDLINE COURIER");
  L.push("Wolverhampton, West Midlands");
  L.push(WORKER_CONFIG.email + "  |  " + WORKER_CONFIG.phoneDisplay);
  if (VAT_REGISTERED) L.push("VAT No: " + (b.vatNumber || "PENDING"));
  L.push("");
  L.push(kind === "final" ? "INVOICE - PAID IN FULL" : (b.status === "deposit_paid" ? "INVOICE - DEPOSIT RECEIVED" : "INVOICE - DEPOSIT DUE"));
  L.push("Invoice: " + b.ref + "-" + (kind === "final" ? "2" : "1"));
  L.push("Date: " + new Date().toISOString().slice(0, 10));
  L.push("");
  L.push("Customer: " + b.name);
  L.push("Phone: " + b.phone);
  if (b.email) L.push("Email: " + b.email);
  L.push("");
  L.push("Collection: " + (b.collectionLine || "") + " " + b.collection);
  L.push("Delivery: " + (b.deliveryLine || "") + " " + b.delivery);
  L.push("Job date: " + (b.jobDate || "TBC"));
  L.push("Job type: " + (b.jobType || ""));
  L.push("Road miles: " + (b.miles || ""));
  L.push("");
  if (VAT_REGISTERED) {
    L.push("Net: " + money2(net));
    L.push("VAT (20%): " + money2(vat));
  }
  L.push("Total: " + money2(total));
  L.push("Deposit (" + DEPOSIT_PERCENT + "%): " + money2(b.depositPence));
  L.push("Paid to date: " + money2(paid));
  L.push("Balance: " + money2(balance));
  L.push("");
  if (kind === "final") {
    L.push("Status: PAID IN FULL. Thank you for your business.");
  } else if (b.status === "deposit_paid") {
    L.push("Status: DEPOSIT RECEIVED. Balance due on completion.");
  } else {
    L.push("Status: DEPOSIT DUE.");
    L.push("");
    L.push("Pay by bank transfer:");
    L.push("  Bank: " + BANK.bank);
    L.push("  Name: " + BANK.name);
    L.push("  Sort code: " + BANK.sort);
    L.push("  Account: " + BANK.account);
    L.push("  Reference: " + b.ref);
  }
  L.push("");
  L.push("Hire-and-reward insurance held. Goods-in-transit and public liability insured.");
  return L.join(String.fromCharCode(10));
}

async function sendInvoice(env, b, kind, toCustomer) {
  if (!env.RESEND_API_KEY || !env.QUOTE_FROM_EMAIL || !env.QUOTE_TO_EMAIL) return;
  const subject = kind === "final" ? "Invoice " + b.ref + "-2 - paid in full" : "Invoice " + b.ref + "-1 - deposit due";
  const to = [env.QUOTE_TO_EMAIL];
  if (toCustomer && b.email) to.push(b.email);
  try {
    await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: "Bearer " + env.RESEND_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ from: env.QUOTE_FROM_EMAIL, to: to, subject: subject, text: invoiceText(b, kind) })
    });
  } catch {}
}

async function handleBooking(request, env) {
  let p;
  try { p = await request.json(); } catch { return json({ error: "Expected JSON." }, 400); }
  const nm = String(p.name || "").trim();
  const ph = String(p.phone || "").trim();
  const col = clean(p.collection);
  const del = clean(p.delivery);
  if (!nm || !ph || !col || !del) return json({ error: "Name, phone and both postcodes are required." }, 400);
  const low = Math.round(Number(p.estimateLow) || 0);
  const high = Math.round(Number(p.estimateHigh) || 0);
  const totalPence = Math.round(high * 100);
  const b = {
    ref: newRef(),
    created: new Date().toISOString(),
    name: nm, phone: ph,
    email: String(p.email || "").trim(),
    collection: col, delivery: del,
    collectionLine: String(p.collectionLine || "").trim(),
    deliveryLine: String(p.deliveryLine || "").trim(),
    jobDate: String(p.jobDate || ""),
    jobType: String(p.jobType || ""),
    miles: String(p.miles || ""),
    notes: String(p.notes || ""),
    totalPence: totalPence,
    depositPence: Math.round(totalPence * DEPOSIT_PERCENT / 100),
    paidPence: 0,
    status: "awaiting_deposit"
  };
  await saveBooking(env, b);
  await sendInvoice(env, b, "deposit", true);
  return json({ ok: true, ref: b.ref, depositPence: b.depositPence, totalPence: b.totalPence });
}

async function handleDeclare(request, env, ref) {
  const b = await loadBooking(env, ref);
  if (!b) return json({ error: "Booking not found." }, 404);
  b.status = "deposit_declared";
  b.paidPence = b.depositPence;
  b.declaredAt = new Date().toISOString();
  await saveBooking(env, b);
  await sendInvoice(env, b, "deposit", true);
  return new Response("", { status: 303, headers: { location: "/pay/" + ref } });
}

async function handleDeposit(request, env) {
  let ref = "";
  let key = "";
  const ct = request.headers.get("content-type") || "";
  if (ct.indexOf("application/json") > -1) {
    const p = await request.json();
    ref = String(p.ref || "");
    key = String(p.key || "");
  } else {
    const f = await request.formData();
    ref = String(f.get("ref") || "");
    key = String(f.get("key") || "");
  }
  if (!env.ADMIN_KEY || key !== env.ADMIN_KEY) return json({ error: "Not authorised." }, 401);
  const b = await loadBooking(env, ref);
  if (!b) return json({ error: "Booking not found." }, 404);
  b.status = "deposit_paid";
  b.paidPence = b.depositPence;
  b.depositPaidAt = new Date().toISOString();
  await saveBooking(env, b);
  await sendInvoice(env, b, "deposit", true);
  return new Response("", { status: 303, headers: { location: "/admin?key=" + encodeURIComponent(key) } });
}

async function handleComplete(request, env) {
  let ref = "";
  let key = "";
  const ct = request.headers.get("content-type") || "";
  if (ct.indexOf("application/json") > -1) {
    const p = await request.json();
    ref = String(p.ref || "");
    key = String(p.key || "");
  } else {
    const f = await request.formData();
    ref = String(f.get("ref") || "");
    key = String(f.get("key") || "");
  }
  if (!env.ADMIN_KEY || key !== env.ADMIN_KEY) return json({ error: "Not authorised." }, 401);
  const b = await loadBooking(env, ref);
  if (!b) return json({ error: "Booking not found." }, 404);
  b.status = "complete";
  b.paidPence = b.totalPence;
  b.completedAt = new Date().toISOString();
  await saveBooking(env, b);
  await sendInvoice(env, b, "final", true);
  return new Response("", { status: 303, headers: { location: "/admin?key=" + encodeURIComponent(key) } });
}

function pageShell(title, inner) {
  const css = "body{margin:0;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,Arial,sans-serif;background:#f5f7fa;color:#0a1622;line-height:1.6}.wrap{max-width:640px;margin:0 auto;padding:28px 18px}.card{background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:22px;margin-bottom:16px}h1{font-size:1.4rem;margin:0 0 12px}h2{font-size:1.05rem;margin:0 0 8px}.row{display:flex;justify-content:space-between;gap:12px;padding:7px 0;border-top:1px dashed #e2e8f0}.row:first-of-type{border-top:0}.k{color:#5d6f80}.v{font-weight:700}.btn{display:inline-block;padding:13px 20px;border-radius:999px;background:#0a1622;color:#fff;text-decoration:none;font-weight:700;border:0;cursor:pointer;font-size:.95rem}.btn.amber{background:#f5a623;color:#241703}.muted{color:#5d6f80;font-size:.88rem}input{width:100%;padding:12px;border:1px solid #e2e8f0;border-radius:10px;margin-bottom:10px;font-size:1rem}";
  return "<!DOCTYPE html><html lang=en-GB><head><meta charset=utf-8><meta name=viewport content='width=device-width, initial-scale=1'><title>" + title + "</title><style>" + css + "</style></head><body><div class=wrap>" + inner + "</div></body></html>";
}

function renderPayPage(b) {
  if (!b) return new Response(pageShell("Not found", "<div class=card><h1>Booking not found</h1><p class=muted>Check your reference.</p></div>"), { status: 404, headers: { "content-type": "text/html; charset=utf-8" } });
  const paid = b.status !== "awaiting_deposit";
  let inner = "<div class=card><h1>Deposit for " + b.ref + "</h1><p class=muted>" + b.collection + " to " + b.delivery + "</p>" +
    "<div class=row><span class=k>Job total</span><span class=v>" + money2(b.totalPence) + "</span></div>" +
    "<div class=row><span class=k>Deposit due (" + DEPOSIT_PERCENT + "%)</span><span class=v>" + money2(b.depositPence) + "</span></div>" +
    "<div class=row><span class=k>Balance on completion</span><span class=v>" + money2(b.totalPence - b.depositPence) + "</span></div></div>";
  if (paid) {
    inner += "<div class=card><h2>Deposit received</h2><p class=muted>Thank you. Your invoice has been emailed. We will confirm once the transfer clears.</p></div>";
  } else {
    inner += "<div class=card><h2>Pay by bank transfer</h2>" +
      "<div class=row><span class=k>Bank</span><span class=v>" + BANK.bank + "</span></div>" +
      "<div class=row><span class=k>Account name</span><span class=v>" + BANK.name + "</span></div>" +
      "<div class=row><span class=k>Sort code</span><span class=v>" + BANK.sort + "</span></div>" +
      "<div class=row><span class=k>Account number</span><span class=v>" + BANK.account + "</span></div>" +
      "<div class=row><span class=k>Reference</span><span class=v>" + b.ref + "</span></div>" +
      "<p class=muted style='margin-top:14px'>Send the deposit using the reference above. As soon as it lands we will email your confirmation and invoice, normally within one working day.</p></div>";
    inner += "<div class=card><h2>Need to arrange something different?</h2><p class=muted>Call <a href='tel:+" + WORKER_CONFIG.whatsappDigits + "'>" + WORKER_CONFIG.phoneDisplay + "</a> or <a href='https://wa.me/" + WORKER_CONFIG.whatsappDigits + "'>WhatsApp us</a> quoting " + b.ref + " and we will sort it out with you.</p></div>";
  }
  return new Response(pageShell("Pay deposit - " + b.ref, inner), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

async function renderAdmin(env, key) {
  if (!env.ADMIN_KEY || key !== env.ADMIN_KEY) {
    return new Response(pageShell("Admin", "<div class=card><h1>Not authorised</h1><p class=muted>Add ?key=YOUR_ADMIN_KEY</p></div>"), { status: 401, headers: { "content-type": "text/html; charset=utf-8" } });
  }
  const quotes = await listQuotes(env);
  const repeats = await listRepeatCustomers(env);
  const all = await listBookings(env);

  let qrows = "";
  for (const q of quotes) {
    const low = (q.guideRange || "").replace(/[^0-9.]/g, " ").trim().split(" ")[0] || "";
    qrows += "<div class=card><h2>" + q.ref + " - " + q.status + "</h2><p class=muted>" + q.name + " | " + q.phone + " | " + q.collection + " to " + q.delivery + "</p>" +
      "<div class=row><span class=k>Guide</span><span class=v>" + (q.guideRange || "-") + "</span></div>" +
      "<div class=row><span class=k>Job date</span><span class=v>" + (q.preferredDate || "-") + "</span></div>" +
      "<div class=row><span class=k>Agreed £</span><span class=v><input id='amt-" + q.id + "' type='number' step='0.01' value='" + low + "' style='width:120px;padding:8px;border:1px solid #e2e8f0;border-radius:8px;text-align:right'></span></div>" +
      "<button class='btn amber' onclick='sendInv(" + q.id + ")'>Send Invoice</button>" +
      "<div id='inv-" + q.id + "' class=muted style='margin-top:8px'>" + (q.status === "Invoiced" ? "Invoiced" : "") + "</div></div>";
  }

  let rrows = "";
  for (const c of repeats) {
    rrows += "<div class=row><span class=k>" + (c.name || c.who) + "</span><span class=v>" + c.n + " quotes &middot; £" + (Math.round((c.total || 0) * 100) / 100).toFixed(2) + "</span></div>";
  }

  const invScript = "<script>function sendInv(id){var a=document.getElementById('amt-'+id);var s=document.getElementById('inv-'+id);var v=parseFloat(a.value);if(!(v>0)){s.textContent='Enter an agreed amount';return;}if(!confirm('Send invoice for £'+v.toFixed(2)+'?')){return;}s.textContent='Sending...';fetch('/api/invoice',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:id,agreedAmount:v,key:'" + key + "'})}).then(function(r){return r.json()}).then(function(d){s.textContent=d.ok?('Invoiced '+d.invoiceRef):('Error: '+(d.error||'failed'));}).catch(function(){s.textContent='Error';});}</script>";

  let rows = "";
  for (const b of all) {
    rows += "<div class=card><h2>" + b.ref + " - " + b.status + "</h2><p class=muted>" + b.name + " | " + b.phone + " | " + b.collection + " to " + b.delivery + "</p>" +
      "<div class=row><span class=k>Total</span><span class=v>" + money2(b.totalPence) + "</span></div>" +
      "<div class=row><span class=k>Deposit</span><span class=v>" + money2(b.depositPence) + "</span></div></div>";
  }
  const form = "<div class=card><h2>Mark deposit received</h2><form method=POST action='/api/admin/deposit'><input name=ref placeholder=MC-XXXX><input type=hidden name=key value='" + key + "'><button class='btn amber' type=submit>Mark deposit received</button></form></div>" + "<div class=card><h2>Mark a job complete</h2><form method=POST action='/api/admin/complete'><input name=ref placeholder=MC-XXXX><input type=hidden name=key value='" + key + "'><button class='btn' type=submit>Mark complete and invoice</button></form></div>";
  const inner = "<h1>Quotes</h1>" + (qrows || "<div class=card><p class=muted>No quotes yet.</p></div>") +
    "<h1>Repeat customers</h1><div class=card>" + (rrows || "<p class=muted>No repeat customers yet.</p>") + "</div>" +
    "<h1>Bookings</h1>" + form + (rows || "<div class=card><p class=muted>No bookings yet.</p></div>") + invScript;

  return new Response(pageShell("Bookings", inner), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

/* ------------------------- service areas ------------------------- */

const AREAS = [
  { slug: "courier-wolverhampton", h1: "Courier in Wolverhampton", area: "Wolverhampton", blurb: "Pre-booked LWB high-top courier work across Wolverhampton, from city centre collections to industrial units in Bilston, Wednesfield and Willenhall." },
  { slug: "man-and-van-wolverhampton", h1: "Man and Van in Wolverhampton", area: "Wolverhampton", blurb: "A long-wheelbase high-top van with a driver who helps with the load, not just the driving. House moves, flat-pack deliveries and single bulky items." },
  { slug: "courier-wolverhampton-to-birmingham", h1: "Courier Wolverhampton to Birmingham", area: "Birmingham", blurb: "Regular pre-booked runs between Wolverhampton and Birmingham. Pallet drops, stock transfers and same-week deliveries with proof of delivery." },
  { slug: "courier-wolverhampton-to-london", h1: "Courier Wolverhampton to London", area: "London", blurb: "Planned London runs with early departures so your delivery lands the same day. Congestion Charge handled in the quoted price." },
  { slug: "courier-bilston", h1: "Courier in Bilston", area: "Bilston", blurb: "Collections and deliveries across Bilston and the surrounding WV14 area, usually within 48 hours of booking." },
  { slug: "courier-dudley", h1: "Courier in Dudley", area: "Dudley", blurb: "LWB courier work across Dudley, Brierley Hill and the Black Country, with fixed prices agreed before we load." },
  { slug: "courier-walsall", h1: "Courier in Walsall", area: "Walsall", blurb: "Pre-booked courier and man and van work across Walsall, Aldridge and Bloxwich." },
  { slug: "courier-coventry", h1: "Courier in Coventry", area: "Coventry", blurb: "Courier runs to Coventry and Warwickshire, planned around your date rather than squeezed in." }
];

function renderAreaPage(a) {
  const c = WORKER_CONFIG;
  const wa = "https://wa.me/" + c.whatsappDigits;
  const others = AREAS.filter((x) => x.slug !== a.slug).slice(0, 6);
  const links = others.map((x) => "<a href='/" + x.slug + "'>" + x.h1 + "</a>").join(" &middot; ");
  const ld = {
    "@context": "https://schema.org",
    "@type": "Service",
    name: a.h1,
    provider: { "@type": "MovingCompany", name: "Midline Courier", telephone: "+" + c.whatsappDigits, url: SITE_URL + "/" },
    areaServed: { "@type": "Place", name: a.area },
    description: a.blurb
  };
  const head = "<!DOCTYPE html><html lang=en-GB><head><meta charset=utf-8><meta name=viewport content='width=device-width, initial-scale=1'><title>" + a.h1 + " | Midline Courier</title><meta name=description content='" + a.blurb + "'><link rel=canonical href='" + SITE_URL + "/" + a.slug + "'><meta name=theme-color content=#0a1622><script type=application/ld+json>" + JSON.stringify(ld) + "</script>";
  const css = "<style>body{margin:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#0a1622;line-height:1.65}.wrap{max-width:720px;margin:0 auto;padding:0 18px}.hero{background:linear-gradient(180deg,#0a1622,#12283d);color:#fff;padding:44px 0 40px;text-align:center}.hero h1{font-size:1.9rem;margin:0 0 12px;letter-spacing:-.02em}.hero p{color:#c3d2e0;margin:0 auto;max-width:52ch}.btn{display:inline-block;padding:14px 22px;border-radius:999px;font-weight:800;text-decoration:none;margin:8px 4px 0}.amber{background:#f5a623;color:#241703}.wa{background:#1faa54;color:#fff}section{padding:30px 0;border-bottom:1px solid #e2e8f0}h2{font-size:1.25rem;margin:0 0 10px}p{margin:0 0 12px}.muted{color:#5d6f80;font-size:.9rem}a{color:#1b3a55}footer{background:#0a1622;color:#93a8bb;padding:26px 0;font-size:.85rem}footer a{color:#fff}</style></head><body>";
  const hero = "<div class=hero><div class=wrap><h1>" + a.h1 + "</h1><p>" + a.blurb + "</p><a class='btn amber' href='/'>Get an instant price</a><a class='btn wa' href='" + wa + "'>WhatsApp us</a></div></div>";
  const body1 = "<section><div class=wrap><h2>How it works</h2><p>This is a pre-booked service, so we ask for at least " + c.defaultLeadHours + " hours notice. That lets us plan the load, the route and the crew around your job, and it means the price is fixed before we load rather than after.</p><p>Enter your collection and delivery postcodes on the <a href='/'>home page</a> and you will see a live price with the actual driving route on a map. No account, no waiting for a callback.</p><p>Collection positioning is charged at £" + c.deadheadRatePerMile.toFixed(2) + "/mile only on miles beyond " + c.freeCollectionRadiusMiles + " from " + c.basePostcode + ". Tolls, parking and waiting time after " + c.freeWaitingMinutes + " free minutes are billed separately.</p></div></section>";
  const body2 = "<section><div class=wrap><h2>Covering " + a.area + " and beyond</h2><p>We are based in Wolverhampton and cover the whole West Midlands, plus pre-booked UK-wide runs. Hire-and-reward insurance held, with goods-in-transit and public liability cover in place.</p><p class=muted>Other areas we cover: " + links + "</p></div></section>";
  const foot = "<footer><div class=wrap><strong>Midline Courier</strong><br>" + c.phoneDisplay + " &middot; <a href='mailto:" + c.email + "'>" + c.email + "</a><br><a href='/'>Back to the main site</a></div></footer></body></html>";
  return head + css + hero + body1 + body2 + foot;
}

/* --------------------- quotes and invoices ----------------------- */

async function listQuotes(env) {
  const r = await env.DB.prepare("SELECT * FROM quotes ORDER BY id DESC LIMIT 200").all();
  return (r.results || []).map((row) => ({ id: row.id, ref: "MC-" + String(row.id).padStart(3, "0"), collection: row.from_pc, delivery: row.to_pc, miles: row.miles, guideRange: row.guide_range, name: row.name, phone: row.phone, email: row.email, preferredDate: row.preferred_date, status: row.status }));
}

function calendarLink(q) {
  const text = q.ref + " - Midline Courier - " + q.collection + " to " + q.delivery;
  const details = "Ref: " + q.ref + String.fromCharCode(10) + "Customer: " + q.name + String.fromCharCode(10) + "Phone: " + q.phone + String.fromCharCode(10) + "Route: " + q.collection + " to " + q.delivery + String.fromCharCode(10) + "Guide: " + q.guideRange;
  return "https://calendar.google.com/calendar/render?action=TEMPLATE&text=" + encodeURIComponent(text) + "&details=" + encodeURIComponent(details) + "&location=" + encodeURIComponent(q.collection);
}

async function sendMail(env, to, subject, text) {
  if (!env.RESEND_API_KEY || !env.QUOTE_FROM_EMAIL) return;
  try {
    await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: "Bearer " + env.RESEND_API_KEY, "Content-Type": "application/json" }, body: JSON.stringify({ from: env.QUOTE_FROM_EMAIL, to: to, subject: subject, text: text }) });
  } catch {}
}

async function handleQuoteV2(request, env) {
  let form;
  try { form = await request.formData(); } catch { return json({ error: "Expected multipart/form-data." }, 400); }
  const f = (k) => { const v = form.get(k); return typeof v === "string" ? v.trim() : ""; };
  const nm = f("name"), ph = f("phone"), col = clean(f("collection")), del = clean(f("delivery"));
  if (!nm || !ph || !col || !del) return json({ error: "Name, phone and both postcodes are required." }, 400);
  if (clean(ph).length < 10) return json({ error: "Please enter a valid UK phone number." }, 400);
  const ins = await env.DB.prepare("INSERT INTO quotes (created_at, from_pc, to_pc, miles, collection_fee, job_type, loading, preferred_date, guide_range, name, phone, email, notes, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(new Date().toISOString(), col, del, Number(f("miles")) || 0, Number(String(f("collectionFee")).replace(/[^0-9.]/g, "")) || 0, f("jobType"), f("loading"), f("preferredDate"), f("estimate"), nm, ph, f("email"), f("notes"), "New Quote").run();
  const ref = "MC-" + String(ins.meta.last_row_id).padStart(3, "0");
  const q = { ref: ref, collection: col, delivery: del, name: nm, phone: ph, email: f("email"), guideRange: f("estimate") };
  const cal = calendarLink(q);
  await sendMail(env, [env.QUOTE_TO_EMAIL], "Quote " + ref + " - " + col + " to " + del,
    ["NEW QUOTE " + ref, "", "Name: " + nm, "Phone: " + ph, "Email: " + (q.email || "not supplied"), "", "Route: " + col + " to " + del, "Guide range: " + f("estimate"), "", "Add to Google Calendar:", cal, "", "Notes:", f("notes") || "(none)"].join(String.fromCharCode(10)));
  const estParts = String(f("estimate")).replace(/[^0-9.]/g, " ").trim().split(/\s+/);
  const estHigh = Number(estParts[1]) || Number(estParts[0]) || 0;
  const dep = (estHigh * 0.25).toFixed(2);
  if (q.email) {
    await sendMail(env, [q.email], "Quote " + ref + " received - Midline Courier",
      ["Hi " + nm + ",", "", "Thanks for your enquiry. Your reference is " + ref + ".", "", "Route: " + col + " to " + del, "Guide price: " + f("estimate"), "", "To lock in your slot, pay the deposit of £" + dep + " by bank transfer:", "  Account name: " + (env.BANK_ACCOUNT_NAME || ""), "  Sort code: " + (env.BANK_SORT_CODE || ""), "  Account number: " + (env.BANK_ACCOUNT_NUMBER || ""), "  Reference: " + ref, "", "View your booking and pay here: " + SITE_URL + "/pay/" + ref, "", "Your slot is only locked in once payment clears.", "Domestic jobs: 25%-50% deposit with the balance due on loading.", "First-time B2B customers: 100% upfront.", "", "Midline Courier", WORKER_CONFIG.phoneDisplay, WORKER_CONFIG.email].join(String.fromCharCode(10)));
  }
  return json({ ok: true, ref: ref });
}

async function sendQuoteInvoice(env, row, kind) {
  const ref = "MC-" + String(row.id).padStart(3, "0");
  const invoiceRef = "INV-" + ref + (kind === "final" ? "-2" : "-1");
  const parts = String(row.guide_range || "").replace(/[^0-9.]/g, " ").trim().split(/\s+/);
  const highV = Number(parts[1]) || Number(parts[0]) || 0;
  const amount = (Number(row.agreed_amount) || highV).toFixed(2);
  const dueDays = Number(env.INVOICE_DUE_DAYS) || 7;
  const dueDate = new Date(Date.now() + dueDays * 86400000).toISOString().slice(0, 10);
  const bank = ["Account name: " + (env.BANK_ACCOUNT_NAME || ""), "Sort code: " + (env.BANK_SORT_CODE || ""), "Account number: " + (env.BANK_ACCOUNT_NUMBER || ""), "Payment reference: " + ref].join("<br>");
  const heading = kind === "final" ? "PAID IN FULL" : (kind === "deposit" ? "DEPOSIT RECEIVED" : "DEPOSIT DUE");
  const html = "<!DOCTYPE html><html><head><meta charset=utf-8><title>" + invoiceRef + "</title><style>body{font-family:Arial,Helvetica,sans-serif;color:#0a1622;max-width:720px;margin:0 auto;padding:32px;line-height:1.6}h1{font-size:22px;margin:0 0 4px}h2{font-size:14px;text-transform:uppercase;letter-spacing:.08em;color:#5d6f80;margin:24px 0 8px}table{width:100%;border-collapse:collapse;margin-top:8px}td{padding:8px 0;border-bottom:1px solid #e2e8f0;vertical-align:top}.r{text-align:right}.tot{font-size:20px;font-weight:bold}.muted{color:#5d6f80;font-size:13px}</style></head><body><h1>Midline Courier</h1><p class=muted>Wolverhampton, West Midlands<br>07827 904521 &middot; quotes@midlinecourier.co.uk<br>https://midlinecourier.co.uk</p><h2>Invoice " + invoiceRef + " - " + heading + "</h2><p class=muted>Issued " + new Date().toISOString().slice(0, 10) + " &middot; Due " + dueDate + "</p><p><strong>" + (row.name || "") + "</strong><br>" + (row.phone || "") + "<br>" + (row.email || "") + "</p><table><tr><td><strong>Collection</strong><br>" + (row.from_pc || "") + "</td><td><strong>Delivery</strong><br>" + (row.to_pc || "") + "</td></tr><tr><td><strong>Job date</strong><br>" + (row.preferred_date || "TBC") + "</td><td><strong>Reference</strong><br>" + ref + "</td></tr></table><h2>Amount</h2><table><tr><td>Carriage</td><td class=r>£" + amount + "</td></tr><tr><td class=tot>Total</td><td class=r tot>£" + amount + "</td></tr></table><h2>Pay by bank transfer</h2><p>" + bank + "</p><p class=muted>Please use " + ref + " as your payment reference. Goods-in-transit and public liability insured.</p></body></html>";
  if (!env.RESEND_API_KEY || !env.QUOTE_FROM_EMAIL) return invoiceRef;
  try {
    await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: "Bearer " + env.RESEND_API_KEY, "Content-Type": "application/json" }, body: JSON.stringify({ from: env.QUOTE_FROM_EMAIL, to: [row.email || env.QUOTE_TO_EMAIL], bcc: [env.QUOTE_TO_EMAIL], subject: invoiceRef + " - Midline Courier - " + heading, html: html }) });
  } catch {}
  return invoiceRef;
}

async function handleInvoice(request, env) {
  let p;
  try { p = await request.json(); } catch { return json({ error: "Expected JSON." }, 400); }
  if (!env.ADMIN_KEY || String(p.key || "") !== env.ADMIN_KEY) return json({ error: "Not authorised." }, 401);
  const id = Number(p.id), agreed = Number(p.agreedAmount);
  if (!id || !(agreed > 0)) return json({ error: "A valid id and agreed amount are required." }, 400);
  const row = await env.DB.prepare("SELECT * FROM quotes WHERE id = ?").bind(id).first();
  if (!row) return json({ error: "Quote not found." }, 404);
  row.agreed_amount = agreed;
  const invoiceRef = await sendQuoteInvoice(env, row, "due");
  await env.DB.prepare("UPDATE quotes SET status = 'Invoiced', agreed_amount = ?, invoiced_at = ? WHERE id = ?").bind(agreed, new Date().toISOString(), id).run();
  return json({ ok: true, invoiceRef: invoiceRef });
}

async function adminAction(request, env, newStatus, kind) {
  let ref = "", key = "";
  const ct = request.headers.get("content-type") || "";
  if (ct.indexOf("application/json") > -1) {
    const p = await request.json();
    ref = String(p.ref || ""); key = String(p.key || "");
  } else {
    const f = await request.formData();
    ref = String(f.get("ref") || ""); key = String(f.get("key") || "");
  }
  if (!env.ADMIN_KEY || key !== env.ADMIN_KEY) return json({ error: "Not authorised." }, 401);
  const numId = Number(String(ref).replace(/[^0-9]/g, "")) || 0;
  const row = numId ? await env.DB.prepare("SELECT * FROM quotes WHERE id = ?").bind(numId).first() : null;
  if (!row) return json({ error: "Quote not found for " + ref }, 404);
  await env.DB.prepare("UPDATE quotes SET status = ? WHERE id = ?").bind(newStatus, row.id).run();
  await sendQuoteInvoice(env, row, kind);
  return new Response("", { status: 303, headers: { location: "/admin?key=" + encodeURIComponent(key) } });
}

async function listRepeatCustomers(env) {
  const r = await env.DB.prepare("SELECT LOWER(COALESCE(NULLIF(email, ''), phone)) AS who, MAX(name) AS name, COUNT(*) AS n, SUM(COALESCE(agreed_amount, 0)) AS total FROM quotes GROUP BY who HAVING COUNT(*) > 1 ORDER BY n DESC LIMIT 50").all();
  return r.results || [];
}

function renderPage() {
  const c = WORKER_CONFIG;
  const tel = "tel:+" + c.whatsappDigits;
  const wa = "https://wa.me/" + c.whatsappDigits;

  const ld = {
    "@context": "https://schema.org",
    "@type": "MovingCompany",
    name: "Midline Courier",
    url: SITE_URL + "/",
    telephone: "+" + c.whatsappDigits,
    email: c.email,
    description:
      "Pre-booked LWB high-top courier and man and van service based in Wolverhampton, covering the West Midlands and UK-wide runs.",
    areaServed: [
      { "@type": "City", name: "Wolverhampton" },
      { "@type": "AdministrativeArea", name: "West Midlands" },
      { "@type": "Country", name: "United Kingdom" },
    ],
    address: {
      "@type": "PostalAddress",
      addressLocality: "Wolverhampton",
      addressRegion: "West Midlands",
      addressCountry: "GB",
    },
  };

  return `<!DOCTYPE html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>LWB Courier &amp; Man &amp; Van Wolverhampton | Instant Price | Midline Courier</title>
<meta name="description" content="Pre-booked LWB high-top courier and man &amp; van in Wolverhampton. Instant online price with live route map. West Midlands and UK-wide. Hire-and-reward and goods-in-transit insured.">
<meta name="theme-color" content="#0a1622">
<link rel="canonical" href="${SITE_URL}/">
<link rel="icon" href="data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20viewBox='0%200%2064%2064'%3E%3Crect%20width='64'%20height='64'%20rx='12'%20fill='%230a1622'/%3E%3Cpath%20d='M14%2046V18h7l11%2015%2011-15h7v28h-7V30l-11%2015-11-15v16z'%20fill='%23f5a623'/%3E%3C/svg%3E">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Midline Courier">
<meta property="og:title" content="LWB Courier &amp; Man &amp; Van Wolverhampton — Instant Price">
<meta property="og:description" content="Instant online price with a live route map. West Midlands and UK-wide runs.">
<meta property="og:url" content="${SITE_URL}/">
<meta property="og:image" content="https://raw.githubusercontent.com/githubsj123/midline-courier/284d1146f390438b9887942fa355d78c4e2ab068/hero-van.jpg">
<meta property="og:locale" content="en_GB">
<meta name="twitter:card" content="summary_large_image">
<meta name="robots" content="index, follow">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;800;900&display=swap">
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css">
<script type="application/ld+json">${JSON.stringify(ld)}</script>
<style>
:root{
  --ink:#0a1622;--ink2:#12283d;--ink3:#1b3a55;
  --paper:#fff;--wash:#f5f7fa;--line:#e2e8f0;
  --amber:#f5a623;--amber2:#ffc457;
  --green:#1faa54;--good:#0f5132;--bad:#b3261e;
  --r:16px;--shadow:0 2px 8px rgba(10,22,34,.06),0 12px 32px rgba(10,22,34,.06);
}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;scroll-behavior:smooth}
body{margin:0;font-family:"Inter",-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;
  color:var(--ink);line-height:1.6;background:var(--paper);padding-bottom:88px}
h1,h2,h3{line-height:1.15;margin:0 0 .5rem;letter-spacing:-.02em}
h1{font-size:1.75rem}h2{font-size:1.45rem}h3{font-size:1.05rem}
p{margin:0 0 .9rem}a{color:var(--ink3)}
.wrap{max-width:1040px;margin:0 auto;padding:0 18px}
.eyebrow{font-size:.74rem;font-weight:800;letter-spacing:.12em;text-transform:uppercase;color:var(--amber)}

/* header */
.head{position:sticky;top:0;z-index:60;background:rgba(10,22,34,.96);backdrop-filter:blur(10px);
  border-bottom:1px solid rgba(255,255,255,.08)}
.head .wrap{display:flex;align-items:center;justify-content:space-between;gap:12px;padding-top:12px;padding-bottom:12px}
.brand{font-weight:900;font-size:1.08rem;color:#fff;letter-spacing:-.03em}
.brand span{color:var(--amber)}
.head a.tel{color:#fff;text-decoration:none;font-weight:800;font-size:.92rem;
  border:1px solid rgba(255,255,255,.25);border-radius:999px;padding:8px 14px;white-space:nowrap}
.head a.tel:hover{background:rgba(255,255,255,.1)}

/* hero */
.hero{background:linear-gradient(rgba(10,22,34,.86),rgba(18,40,61,.94)),url('https://raw.githubusercontent.com/githubsj123/midline-courier/284d1146f390438b9887942fa355d78c4e2ab068/hero-van.jpg') center/cover no-repeat,radial-gradient(1200px 500px at 80% -10%,rgba(245,166,35,.18),transparent 60%),linear-gradient(180deg,var(--ink),var(--ink2));color:#fff;padding:44px 0 52px;text-align:center}
.hero h1{font-size:2.05rem;max-width:24ch;margin-left:auto;margin-right:auto}.hero .lede{margin-left:auto;margin-right:auto}.hero .cta{justify-content:center}.trust{justify-content:center;max-width:780px;margin-left:auto;margin-right:auto}
.hero .lede{color:#c3d2e0;font-size:1rem;max-width:52ch}
.hero .cta{display:flex;gap:10px;flex-wrap:wrap;margin-top:20px}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;padding:14px 22px;
  border-radius:999px;font-weight:800;font-size:.95rem;text-decoration:none;border:1px solid transparent;
  cursor:pointer;font-family:inherit;transition:transform .06s,filter .15s}
.btn:active{transform:translateY(1px)}
.btn-amber{background:linear-gradient(180deg,var(--amber2),var(--amber));color:#241703}
.btn-wa{background:var(--green);color:#fff}
.btn-dark{background:var(--ink);color:#fff;width:100%}
.btn-dark[disabled]{opacity:.55;cursor:progress}
.btn-outline{background:transparent;color:#fff;border-color:rgba(255,255,255,.35)}
.trust{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:22px 0 0;padding:0;list-style:none}
@media(min-width:720px){.trust{grid-template-columns:repeat(4,1fr)}}
.trust li{font-size:.78rem;color:#c3d2e0;border:1px solid rgba(255,255,255,.16);
  border-radius:10px;padding:9px 11px;background:rgba(255,255,255,.04)}

/* sections */
section{padding:34px 0;border-bottom:1px solid var(--line)}
section:last-of-type{border-bottom:0}
.sec-head{max-width:62ch;margin:0 0 26px;text-align:left}
.card{background:#fff;border:1px solid var(--line);border-radius:var(--r);padding:18px;box-shadow:var(--shadow)}
.muted{color:#5d6f80;font-size:.88rem}

/* forms */
.field{margin-bottom:15px;position:relative}
.field label{display:block;font-size:.8rem;font-weight:800;margin-bottom:6px;letter-spacing:.01em}
.field .req{color:var(--bad)}
input[type=text],input[type=tel],input[type=email],input[type=date],input[type=time],
input[type=number],textarea,select{width:100%;padding:13px;border:1px solid var(--line);
  border-radius:11px;font-size:1rem;font-family:inherit;color:var(--ink);background:#fff}
input:focus,textarea:focus,select:focus{outline:2px solid var(--amber);outline-offset:1px;border-color:var(--amber)}
input.bad{border-color:var(--bad);background:#fff7f6}
textarea{min-height:86px;resize:vertical}
.row{display:grid;gap:13px}
@media(min-width:660px){.row.two{grid-template-columns:1fr 1fr}}
.hint{font-size:.76rem;color:#7b8b9a;margin-top:5px}

/* postcode autocomplete */
.suggest{position:absolute;left:0;right:0;top:100%;z-index:40;background:#fff;border:1px solid var(--line);
  border-radius:11px;box-shadow:var(--shadow);margin-top:4px;overflow:hidden;display:none}
.suggest button{display:block;width:100%;text-align:left;padding:11px 13px;border:0;background:#fff;
  font:inherit;font-size:.92rem;cursor:pointer;border-bottom:1px solid var(--wash)}
.suggest button:last-child{border-bottom:0}
.suggest button:hover{background:var(--wash)}

/* segmented */
.seg{display:grid;gap:8px}
@media(min-width:540px){.seg.three{grid-template-columns:repeat(3,1fr)}}
.seg label{margin:0}
.seg input{position:absolute;opacity:0;width:0;height:0}
.seg span{display:block;text-align:center;padding:12px 8px;border:1px solid var(--line);border-radius:11px;
  font-size:.85rem;font-weight:700;background:#fff;cursor:pointer;transition:all .12s}
.seg input:checked+span{background:var(--ink);color:#fff;border-color:var(--ink)}
.check{display:flex;gap:10px;align-items:flex-start;font-size:.9rem}
.check input{width:20px;height:20px;margin-top:2px;flex:0 0 auto;accent-color:var(--ink)}

/* estimate */
.est{background:linear-gradient(180deg,#fff,var(--wash));border:1px solid var(--line);
  border-radius:var(--r);padding:16px;margin-top:8px}
.est-top{display:flex;align-items:baseline;justify-content:space-between;gap:10px;flex-wrap:wrap}
.est-top strong{font-size:1.75rem;letter-spacing:-.03em}
.lines{list-style:none;margin:12px 0 0;padding:0;font-size:.88rem}
.lines li{display:flex;justify-content:space-between;gap:12px;padding:6px 0;border-top:1px dashed var(--line)}
.lines li:first-child{border-top:0}
.lines li span:last-child{font-weight:700;white-space:nowrap;font-variant-numeric:tabular-nums}

/* map */
.mapwrap{margin-top:16px;display:none}
.mapwrap.on{display:block}
#map{height:340px;border-radius:var(--r);border:1px solid var(--line);z-index:1}
@media(min-width:720px){#map{height:420px}}
.mapbar{display:flex;gap:10px;flex-wrap:wrap;margin-top:10px}
.chip{background:var(--ink);color:#fff;border-radius:999px;padding:8px 14px;font-size:.82rem;font-weight:700}
.chip.amber{background:var(--amber);color:#241703}

/* notices + status */
.notice{background:#fff8e9;border:1px solid #f0d9a8;border-radius:12px;padding:13px;font-size:.85rem;color:#5a4415}
.status{font-size:.9rem;margin-top:12px;min-height:1.2em}
.status.ok{display:block;color:var(--good);background:#d1e7dd;border:1px solid #a3cfbb;
  border-radius:11px;padding:11px 13px;font-weight:700}
.status.err{color:var(--bad);font-weight:700}
#jsError{display:none;background:#fdecea;border:1px solid #f5c6c2;color:#7a1c16;
  border-radius:11px;padding:12px;font-size:.88rem;margin:14px 0}

/* tiles / lists */
.grid{display:grid;gap:14px}
@media(min-width:660px){.grid.three{grid-template-columns:repeat(3,1fr)}.grid.two{grid-template-columns:1fr 1fr}}
.tile{border:1px solid var(--line);border-radius:var(--r);padding:18px;background:#fff;box-shadow:var(--shadow)}
.tile h3{margin-bottom:.4rem}
.tile p{font-size:.89rem;color:#5d6f80;margin:0}
.tile .ico{font-size:1.4rem;margin-bottom:8px;display:block}
.photo{background:linear-gradient(135deg,#12283d,#0a1622);background-size:cover;background-position:center;border-radius:16px;min-height:260px;border:1px solid var(--line)}
@media(min-width:660px){.photo{min-height:320px}}
ul.plain{margin:0 0 .9rem;padding-left:1.15rem;font-size:.93rem}
ul.plain li{margin-bottom:.45rem}

/* dark band */
.band{background:linear-gradient(180deg,var(--ink2),var(--ink));color:#fff}
.band h2,.band h3{color:#fff}
.band p,.band li{color:#c3d2e0}
.band .tile{background:rgba(255,255,255,.05);border-color:rgba(255,255,255,.12);box-shadow:none}
.band .tile p{color:#c3d2e0}

/* capacity */
.cap{border:1px solid var(--line);border-radius:var(--r);overflow:hidden}
.cap table{width:100%;border-collapse:collapse;font-size:.9rem}
.cap th,.cap td{text-align:left;padding:11px 13px;border-bottom:1px solid var(--line)}
.cap th{background:var(--wash);font-size:.75rem;text-transform:uppercase;letter-spacing:.05em;color:#5d6f80}
.cap tr:last-child td{border-bottom:0}

details{border:1px solid var(--line);border-radius:12px;padding:14px;background:#fff;margin-bottom:10px}
details summary{cursor:pointer;font-weight:800;font-size:.93rem}
details[open] summary{margin-bottom:10px}
details p,details ul{font-size:.87rem}

footer{background:var(--ink);color:#93a8bb;padding:30px 0 38px;font-size:.85rem}
footer a{color:#fff}
footer .brand{color:#fff;margin-bottom:10px}

.sticky{position:fixed;left:0;right:0;bottom:0;z-index:70;display:grid;grid-template-columns:1fr 1fr;gap:10px;
  padding:10px 12px calc(10px + env(safe-area-inset-bottom));background:rgba(10,22,34,.97);
  border-top:1px solid rgba(255,255,255,.12)}
.sticky .btn{width:100%;padding:14px 10px}
@media(min-width:860px){.sticky{display:none}body{padding-bottom:0}.hero h1{font-size:2.4rem}}
/* centring overrides - must stay last */
.hero{text-align:center}
.hero .wrap{display:flex;flex-direction:column;align-items:center;text-align:center}
.hero h1{text-align:center;margin-left:auto;margin-right:auto}
.hero .lede{text-align:center;margin-left:auto;margin-right:auto}
.hero .cta{justify-content:center;width:100%}
.hero .trust{display:flex;flex-wrap:wrap;justify-content:center;align-items:stretch;gap:8px;margin:22px auto 0;width:100%;max-width:100%;padding:0;list-style:none}.hero .trust li{flex:0 1 auto;white-space:normal;text-align:center;padding:8px 10px;font-size:.76rem}
@media(max-width:480px){.hero h1{font-size:1.6rem}.hero{padding:32px 0 38px}.hero .lede{font-size:.94rem}}
</style>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"FAQPage","mainEntity":[{"@type":"Question","name":"How much notice do you need?","acceptedAnswer":{"@type":"Answer","text":"At least 48 hours. This is a pre-booked service, not an on-demand one."}},{"@type":"Question","name":"Is the price on this page the final price?","acceptedAnswer":{"@type":"Answer","text":"It is a working estimate based on road miles and the options you pick. We confirm the final figure before we load."}},{"@type":"Question","name":"What is not included?","acceptedAnswer":{"@type":"Answer","text":"Tolls, parking, waiting time beyond 30 free minutes at 25 pounds per hour, and ferry crossings."}},{"@type":"Question","name":"Are you insured?","acceptedAnswer":{"@type":"Answer","text":"Yes. Hire-and-reward insurance held, with goods-in-transit and public liability cover in place."}},{"@type":"Question","name":"Can I cancel?","acceptedAnswer":{"@type":"Answer","text":"Free cancellation and free changes with 24 or more hours notice."}}]}</script>
</head>
<body>
<script>window.onerror=function(m,u,l){var b=document.getElementById("jsError");if(b){b.style.display="block";b.textContent="Page error: "+m+" (line "+l+"). Please call or WhatsApp ${c.phoneDisplay} for a price.";}return false;};</script>

<header class="head"><div class="wrap">
  <div class="brand">Midline<span>Courier</span></div>
  <a class="tel" href="${tel}">${c.phoneDisplay}</a>
</div></header>

<div class="hero"><div class="wrap">
  <div class="eyebrow">Wolverhampton &middot; West Midlands &middot; UK-wide</div>
  <h1>Pre-booked LWB High-Top Courier &amp; Man &amp; Van in Wolverhampton</h1>
  <p class="lede">Instant online price with a live route map. Long-wheelbase, high-top van work for businesses and households — planned ${c.defaultLeadHours} hours ahead so the price is fixed before we load.</p>
  <div class="cta">
    <a class="btn btn-amber" href="#quote">Get my price</a>
    <a class="btn btn-wa" href="${wa}" rel="noopener">WhatsApp us</a>
  </div>
  <ul class="trust">
    <li>Hire &amp; reward insurance</li>
    <li>Goods-in-transit insured</li>
    <li>Public liability insured</li>
    <li>Fixed price before loading</li>
    <li>Proof of delivery as standard</li>
  </ul>
</div></div>

<div class="wrap"><div id="jsError" role="alert"></div></div>

<section id="quote"><div class="wrap">
  <div class="sec-head">
    <div class="eyebrow">Step 1</div>
    <h2>Build your price</h2>
    <p class="muted">Pick your addresses and the price updates instantly — no account, no waiting for a callback.</p>
  </div>

  <div class="card">
    <div class="row two">
      <div class="field">
        <label for="calcFrom">Collection postcode <span class="req">*</span></label>
        <input id="calcFrom" type="text" value="WV1 1AA" autocomplete="off" placeholder="e.g. WV1 1AA">
        <div class="suggest" id="fromSuggest"></div>
        <div class="hint" id="fromTown">Start typing for suggestions</div>
      </div>
      <div class="field">
        <label for="calcTo">Delivery postcode <span class="req">*</span></label>
        <input id="calcTo" type="text" value="B1 1BB" autocomplete="off" placeholder="e.g. B1 1BB">
        <div class="suggest" id="toSuggest"></div>
        <div class="hint" id="toTown">Start typing for suggestions</div>
      </div>
    </div>

    <div class="row two">
      <div class="field">
        <label for="calcFromLine">Collection address</label>
        <input id="calcFromLine" type="text" autocomplete="off" placeholder="Building number and street">
        <div class="suggest" id="fromAddrSuggest"></div>
      </div>
      <div class="field">
        <label for="calcToLine">Delivery address</label>
        <input id="calcToLine" type="text" autocomplete="off" placeholder="Building number and street">
        <div class="suggest" id="toAddrSuggest"></div>
      </div>
    </div>

    <div class="field">
      <label>Job type</label>
      <div class="seg three" role="radiogroup" aria-label="Job type">
        <label><input type="radio" name="calcJobType" value="B2B Freight" checked><span>B2B Freight</span></label>
        <label><input type="radio" name="calcJobType" value="Man &amp; Van"><span>Man &amp; Van</span></label>
        <label><input type="radio" name="calcJobType" value="Long-Distance"><span>Long-Distance</span></label>
      </div>
    </div>

    <div class="field">
      <label>Loading help</label>
      <div class="seg three" role="radiogroup" aria-label="Loading help">
        <label><input type="radio" name="calcLoading" value="kerbside" checked><span>Kerbside</span></label>
        <label><input type="radio" name="calcLoading" value="driverHelps"><span>Driver helps +£${c.loadingAddOns.driverHelps}</span></label>
        <label><input type="radio" name="calcLoading" value="twoPersonCrew"><span>2-person crew +£${c.loadingAddOns.twoPersonCrew}</span></label>
      </div>
    </div>

    <div class="row two">
      <div class="field">
        <label for="calcDrops">Extra drops (£${c.extraDropFee} each)</label>
        <input id="calcDrops" type="number" min="0" max="10" step="1" value="0" inputmode="numeric">
      </div>
      <div class="field">
        <label>Central London</label>
        <label class="check" for="calcCongestion">
          <input id="calcCongestion" type="checkbox">
          <span>Congestion Charge applies (+£${c.londonCongestionCharge})</span>
        </label>
      </div>
    </div>

    <div class="row two">
      <div class="field">
        <label for="calcDate">Preferred date</label>
        <input id="calcDate" type="date">
      </div>
      <div class="field">
        <label for="calcTime">Preferred time</label>
        <input id="calcTime" type="time" value="09:00">
      </div>
    </div>

    <button class="btn btn-dark" id="calcBtn" type="button">Show route &amp; exact price</button>
    <div class="status" id="calcStatus" role="status" aria-live="polite"></div>

    <div class="est" aria-live="polite">
      <div class="est-top">
        <span class="muted" id="calcDistance">~16.5 road miles</span>
        <strong id="calcTotal">£65 – £75</strong>
      </div>
      <ul class="lines" id="calcLines"></ul>
    </div>

    <div class="mapwrap" id="mapWrap">
      <div id="map"></div>
      <div class="mapbar">
        <span class="chip" id="chipMiles">—</span>
        <span class="chip amber" id="chipTime">—</span>
      </div>
    </div>

    <p class="muted" style="margin-top:14px">
      Collection positioning is charged at £${c.deadheadRatePerMile.toFixed(2)}/mile only on miles beyond
      ${c.freeCollectionRadiusMiles} from ${c.basePostcode}. Tolls, parking and waiting time after
      ${c.freeWaitingMinutes} free minutes (£${c.waitingRatePerHour}/hour) are billed separately.
      Ferry crossings, Northern Ireland and the Scottish islands are priced manually on request.
    </p>
  </div>
</div></section>

<section id="book"><div class="wrap">
  <div class="sec-head">
    <div class="eyebrow">Step 2</div>
    <h2>Confirm your booking</h2>
    <p class="muted">We need a name, a phone number and both postcodes so we can confirm the price and the slot.</p>
  </div>

  <form class="card" id="quoteForm" novalidate>
    <div class="row two">
      <div class="field">
        <label for="name">Name <span class="req">*</span></label>
        <input id="name" name="name" type="text" autocomplete="name" required>
      </div>
      <div class="field">
        <label for="phone">Phone <span class="req">*</span></label>
        <input id="phone" name="phone" type="tel" autocomplete="tel" required placeholder="07…">
      </div>
    </div>

    <div class="field">
      <label for="email">Email</label>
      <input id="email" name="email" type="email" autocomplete="email">
    </div>

    <div class="row two">
      <div class="field">
        <label for="collection">Collection postcode <span class="req">*</span></label>
        <input id="collection" name="collection" type="text" autocomplete="off" required>
      </div>
      <div class="field">
        <label for="delivery">Delivery postcode <span class="req">*</span></label>
        <input id="delivery" name="delivery" type="text" autocomplete="off" required>
      </div>
    </div>

    <div class="row two">
      <div class="field">
        <label for="collectionLine">Collection address</label>
        <input id="collectionLine" name="collectionLine" type="text" autocomplete="off" placeholder="Building number and street">
      </div>
      <div class="field">
        <label for="deliveryLine">Delivery address</label>
        <input id="deliveryLine" name="deliveryLine" type="text" autocomplete="off" placeholder="Building number and street">
      </div>
    </div>

    <input type="hidden" id="collectionTown" name="collectionTown">
    <input type="hidden" id="deliveryTown" name="deliveryTown">

    <div class="row two">
      <div class="field">
        <label for="preferredDate">Preferred date</label>
        <input id="preferredDate" name="preferredDate" type="date">
      </div>
      <div class="field">
        <label for="preferredTime">Preferred time</label>
        <input id="preferredTime" name="preferredTime" type="time" value="09:00">
      </div>
    </div>

    <div class="row two">
      <div class="field">
        <label for="jobType">Job type</label>
        <select id="jobType" name="jobType">
          <option>B2B Freight</option><option>Man &amp; Van</option><option>Long-Distance</option>
        </select>
      </div>
      <div class="field">
        <label for="loading">Loading help</label>
        <select id="loading" name="loading">
          <option value="kerbside">Kerbside</option>
          <option value="driverHelps">Driver helps (+£${c.loadingAddOns.driverHelps})</option>
          <option value="twoPersonCrew">2-person crew (+£${c.loadingAddOns.twoPersonCrew})</option>
        </select>
      </div>
    </div>

    <div class="row two">
      <div class="field">
        <label for="extraDrops">Extra drops (£${c.extraDropFee} each)</label>
        <input id="extraDrops" name="extraDrops" type="number" min="0" max="10" step="1" value="0" inputmode="numeric">
      </div>
      <div class="field">
        <label>Central London</label>
        <label class="check" for="congestion">
          <input id="congestion" name="congestion" type="checkbox" value="yes">
          <span>Congestion Charge applies (+£${c.londonCongestionCharge})</span>
        </label>
      </div>
    </div>

    <div class="field">
      <label for="notes">Job notes</label>
      <textarea id="notes" name="notes" placeholder="What are we moving? Dimensions, weight, access, stairs, parking restrictions, timings."></textarea>
    </div>

    <button class="btn btn-dark" id="submitBtn" type="submit">Send my quote request</button>
    <div class="status" id="formStatus" role="status" aria-live="polite"></div>

    <p class="muted" style="margin-top:16px">Prefer to talk it through? Send the same details straight to us on WhatsApp.</p>
    <a id="waQuote" class="btn btn-wa" style="width:100%" href="${wa}" rel="noopener">Send Quote on WhatsApp</a>
    <p class="muted" style="margin-top:10px">Bulky-item photos can be attached directly in WhatsApp — usually the fastest way to an accurate price.</p>
  </form>
</div></section>

<section id="services"><div class="wrap">
  <div class="sec-head">
    <div class="eyebrow">What we move</div>
    <h2>Built for trade, trusted by households</h2>
  </div>
  <div class="photo" style="background-image:url('https://raw.githubusercontent.com/githubsj123/midline-courier/284d1146f390438b9887942fa355d78c4e2ab068/driver-loading.png');margin-bottom:18px" role="img" aria-label="Midline Courier driver unloading boxes from a high-top van"></div>
  <div class="grid three">
    <div class="tile"><span class="ico">📦</span><h3>B2B freight</h3><p>Pallets, stock transfers and machinery parts between Midlands units. Booked slots, proof of delivery, one invoice.</p></div>
    <div class="tile"><span class="ico">🛋️</span><h3>Man &amp; van</h3><p>Flat-pack furniture, appliances and house moves with a driver who helps, not just drives.</p></div>
    <div class="tile"><span class="ico">🛣️</span><h3>Long-distance</h3><p>Planned UK-wide runs. One van, one driver, one price — no relay handovers and no surprise re-quotes.</p></div>
  </div>
</div></section>

<section id="business" class="band"><div class="wrap">
  <div class="sec-head">
    <div class="eyebrow">For business</div>
    <h2>An account that runs itself</h2>
    <p>If you move stock regularly, a standing account removes the admin from every job.</p>
  </div>
  <div class="grid three">
    <div class="tile"><h3>Fixed rates</h3><p>Agreed per-mile pricing held for the quarter, so you can quote your own customers with confidence.</p></div>
    <div class="tile"><h3>Priority slots</h3><p>Account customers get first refusal on the day's runs, including early-morning drops.</p></div>
    <div class="tile"><h3>Clean paperwork</h3><p>Signed proof of delivery on every job and a single monthly invoice with job references.</p></div>
  </div>
  <p style="margin-top:20px"><a class="btn btn-amber" href="mailto:${c.email}?subject=Business%20account%20enquiry">Open a business account</a></p>
</div></section>

<section id="couriers"><div class="wrap">
  <div class="sec-head">
    <div class="eyebrow">Drive with us</div>
    <h2>Couriers &amp; owner-drivers welcome</h2>
    <p class="muted">We are building a small, reliable panel of drivers across the West Midlands. If you run a clean LWB or high-top van and take the work seriously, we want to hear from you.</p>
  </div>
  <div class="grid two">
    <div class="tile"><h3>What we look for</h3>
      <ul class="plain" style="margin-bottom:0">
        <li>LWB or high-top van, well maintained</li>
        <li>Hire-and-reward and goods-in-transit cover</li>
        <li>Reliable, on time, and contactable</li>
        <li>Happy to handle loading when asked</li>
      </ul>
    </div>
    <div class="tile"><h3>What you get</h3>
      <ul class="plain" style="margin-bottom:0">
        <li>Pre-booked work, not scramble bidding</li>
        <li>Clear rates agreed before you set off</li>
        <li>Prompt payment on a fixed schedule</li>
        <li>Routes planned, so you just drive</li>
      </ul>
    </div>
  </div>
  <p style="margin-top:18px"><a class="btn btn-outline" href="mailto:${c.email}?subject=Courier%20application" style="border-color:var(--ink);color:var(--ink)">Apply to drive with us</a></p>
</div></section>

<section id="capacity"><div class="wrap">
  <div class="sec-head"><h2>LWB High-Top capacity</h2>
  <p class="muted">A long-wheelbase high-top van carries more than a standard panel van — and takes taller loads standing up.</p></div>
  <!-- EDITABLE: LWB High-Top capacity. Change the figures in this table to match your van. -->
  <div class="cap"><table>
    <thead><tr><th>Dimension</th><th>Capacity</th></tr></thead>
    <tbody>
      <tr><td>Load length</td><td>Approx. 4.0 m</td></tr>
      <tr><td>Load width</td><td>Approx. 1.75 m</td></tr>
      <tr><td>Internal height</td><td>Approx. 1.9 m (stand-up)</td></tr>
      <tr><td>Payload</td><td>Approx. 1,200–1,400 kg</td></tr>
      <tr><td>Volume</td><td>Approx. 13–15 m³</td></tr>
      <tr><td>Typical loads</td><td>Pallets, flat-pack furniture, appliances, shop fittings, event kit, machinery parts</td></tr>
    </tbody>
  </table></div>
  <p class="muted" style="margin-top:10px">Not sure it fits? Send the dimensions on WhatsApp and we'll tell you straight.</p>
</div></section>

<section id="coverage"><div class="wrap">
  <div class="sec-head"><h2>Where we cover</h2></div>
  <ul class="plain">
    <li><strong>Wolverhampton</strong> — our base. Collections and deliveries across the borough.</li>
    <li><strong>West Midlands</strong> — Birmingham, Dudley, Walsall, Sandwell, Solihull, Coventry and the surrounding towns.</li>
    <li><strong>UK-wide runs</strong> — pre-booked long-distance work, planned around your date.</li>
  </ul>
  <div class="notice"><strong>Priced manually on request:</strong> ferry crossings, Northern Ireland and the Scottish islands. Tolls, parking and waiting time after ${c.freeWaitingMinutes} free minutes (£${c.waitingRatePerHour}/hour) are billed separately.</div>
</div></section>

<section id="payments"><div class="wrap">
  <div class="sec-head"><h2>Payment &amp; insurance</h2></div>
  <ul class="plain">
    <li>Hire-and-reward insurance held, with goods-in-transit and public liability cover in place.</li>
    <li>Domestic jobs: 25%–50% deposit to secure the booking, with the balance due on loading.</li>
    <li>First-time B2B customers: 100% upfront.</li>
    <li>Free cancellation and free changes with 24+ hours' notice.</li>
  </ul>
  <p class="muted">Questions about invoicing or account terms? Email <a href="mailto:${c.email}">${c.email}</a>.</p>
</div></section>

<section id="routes"><div class="wrap">
  <div class="sec-head">
    <div class="eyebrow">Popular runs</div>
    <h2>Routes we drive every week</h2>
    <p class="muted">Fixed prices on the runs we know best — no guessing, no re-quotes.</p>
  </div>
  <div class="grid three">
    <div class="tile"><h3>Wolverhampton to Birmingham</h3><p>Pre-booked LWB runs between the Black Country and Birmingham city centre, with proof of delivery.</p></div>
    <div class="tile"><h3>Wolverhampton to London</h3><p>Early-morning departures for London drops, with the Congestion Charge handled in the price.</p></div>
    <div class="tile"><h3>West Midlands to anywhere</h3><p>UK-wide long-distance work planned around your date. One van, one driver, one price.</p></div>
  </div>
</div></section>

<section id="faq"><div class="wrap">
  <div class="sec-head"><h2>Common questions</h2></div>
  <details><summary>How much notice do you need?</summary><p>At least ${c.defaultLeadHours} hours. This is a pre-booked service, not an on-demand one — that's how we keep the price fixed and the van available.</p></details>
  <details><summary>Is the price on this page the final price?</summary><p>It's a working estimate based on road miles and the options you pick. We confirm the final figure before we load, and it doesn't change afterwards unless the job itself changes.</p></details>
  <details><summary>What isn't included?</summary><p>Tolls, parking, waiting time beyond ${c.freeWaitingMinutes} free minutes (£${c.waitingRatePerHour}/hour), and ferry crossings. Northern Ireland and the Scottish islands are quoted manually.</p></details>
  <details><summary>Are you insured?</summary><p>Yes — hire-and-reward insurance held, with goods-in-transit and public liability cover in place.</p></details>
  <details><summary>Can I cancel?</summary><p>Free cancellation and free changes with 24+ hours' notice.</p></details>
</div></section>

<footer><div class="wrap">
  <div class="brand">Midline<span style="color:var(--amber)">Courier</span></div>
  <p>Pre-booked LWB high-top courier &amp; man &amp; van. Based in Wolverhampton, covering the West Midlands and UK-wide runs.</p>
  <p><a href="${tel}">${c.phoneDisplay}</a> &middot; <a href="${wa}" rel="noopener">WhatsApp</a> &middot; <a href="mailto:${c.email}">${c.email}</a></p>
  <details><summary>Privacy Policy</summary>
    <p>We collect only what we need to quote and run your job: your name, phone number, email address, collection and delivery addresses and postcodes, preferred date and time, and any notes you send us.</p>
    <ul class="plain">
      <li>Your details are used to prepare your quote, arrange the job and keep you updated. We do not sell your data.</li>
      <li>Quote requests are emailed to us through a transactional email provider. Postcode lookups are sent to a public postcode service and route calculations to a routing service — in both cases only the postcodes, never your name or contact details.</li>
      <li>We keep job records only as long as needed for accounting, insurance and legal obligations.</li>
      <li>You can ask us to correct or delete your details at any time by emailing <a href="mailto:${c.email}">${c.email}</a>.</li>
    </ul>
  </details>
  <p style="margin-top:16px">&copy; <span id="year">2026</span> Midline Courier. All rights reserved.</p>
</div></footer>

<div class="sticky">
  <a class="btn btn-amber" href="${tel}">Call</a>
  <a class="btn btn-wa" href="${wa}" rel="noopener">WhatsApp</a>
</div>

<script>var WORKER_CONFIG = ${JSON.stringify(c)};</script>
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<script>
(function () {
  "use strict";
  var cfg = window.WORKER_CONFIG || {};
  var state = { miles: 16.5, minutes: 0, collectionMiles: 0, collectionFee: 0, towns: { from: "", to: "" } };
  var map = null, routeLine = null, pinA = null, pinB = null;

  function $(id) { return document.getElementById(id); }
  function money(n) { var v = Math.round(n * 100) / 100; return "£" + (v % 1 === 0 ? String(v) : v.toFixed(2)); }
  function pad(n) { return (n < 10 ? "0" : "") + n; }
  function leadDate() {
    var d = new Date(Date.now() + (cfg.defaultLeadHours || 48) * 3600000);
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
  }
  function radioVal(name) {
    var ns = document.getElementsByName(name);
    for (var i = 0; i < ns.length; i++) { if (ns[i].checked) { return ns[i].value; } }
    return "";
  }
  function setStatus(node, msg, kind) { if (!node) { return; } node.textContent = msg || ""; node.className = "status" + (kind ? " " + kind : ""); }
  function showError(msg) { var b = $("jsError"); if (b) { b.style.display = "block"; b.textContent = msg; } }

  /* ---------- postcode autocomplete ---------- */
  function loadAddresses(pc, addrId, addrListId) {
    var input = $(addrId), list = $(addrListId);
    if (!input || !list) { return; }
    list.innerHTML = "";
    list.style.display = "none";
    fetch("/api/address?postcode=" + encodeURIComponent(pc))
      .then(function (r) { return r.json(); })
      .then(function (d) {
        var note = document.getElementById(addrListId + "Note");
        if (!note) {
          note = document.createElement("div");
          note.id = addrListId + "Note";
          note.className = "hint";
          list.parentNode.appendChild(note);
        }
        if (d && d.error) { note.textContent = d.error; return; }
        if (d && d.configured === false) { note.textContent = "Address lookup is not configured."; return; }
        note.textContent = "";
        var items = (d && d.addresses) || [];
        if (!items.length) { note.textContent = "No addresses returned for this postcode."; return; }
        items.slice(0, 15).forEach(function (a) {
          var b = document.createElement("button");
          b.type = "button";
          b.textContent = a.line + (a.town ? ", " + a.town : "");
          b.addEventListener("click", function () {
            input.value = a.line;
            list.style.display = "none";
            list.innerHTML = "";
            update();
          });
          list.appendChild(b);
        });
        list.style.display = "block";
      })
      .catch(function () {});
  }

  function attachPostcode(inputId, suggestId, townId, key, addrId, addrListId) {
    var input = $(inputId), list = $(suggestId), town = $(townId), timer = null;

    function close() { list.style.display = "none"; list.innerHTML = ""; }

    function pick(pc) {
      input.value = pc;
      close();
      input.classList.remove("bad");
      fetch("https://api.postcodes.io/postcodes/" + encodeURIComponent(pc))
        .then(function (r) { return r.json(); })
        .then(function (d) {
          var x = d && d.result;
          if (!x) { return; }
          var label = [x.admin_district, x.region].filter(Boolean).join(", ");
          state.towns[key] = label;
          town.textContent = label || "Postcode found";
          syncForm();
        })
        .catch(function () { town.textContent = "Postcode found"; });
      loadAddresses(pc, addrId, addrListId);
      recalcRoute();
    }

    input.addEventListener("input", function () {
      var q = input.value.split(" ").join("").toUpperCase();
      clearTimeout(timer);
      if (q.length < 2) { close(); return; }
      timer = setTimeout(function () {
        fetch("https://api.postcodes.io/postcodes/" + encodeURIComponent(q) + "/autocomplete")
          .then(function (r) { return r.json(); })
          .then(function (d) {
            var items = (d && d.result) || [];
            list.innerHTML = "";
            if (!items.length) { close(); return; }
            items.slice(0, 6).forEach(function (pc) {
              var b = document.createElement("button");
              b.type = "button";
              b.textContent = pc;
              b.addEventListener("click", function () { pick(pc); });
              list.appendChild(b);
            });
            list.style.display = "block";
          })
          .catch(function () { close(); });
      }, 220);
    });

    input.addEventListener("blur", function () { setTimeout(close, 180); });
    input.addEventListener("change", function () {
      var q = input.value.split(" ").join("").toUpperCase();
      if (q.length >= 5) { pick(q); }
    });
  }

  /* ---------- pricing ---------- */
  function compute() {
    var loading = radioVal("calcLoading") || "kerbside";
    var drops = parseInt($("calcDrops").value, 10); if (!(drops > 0)) { drops = 0; }
    var lines = [];
    var base = Math.max(cfg.minimumCharge, (cfg.calloutFee || 0) + state.miles * cfg.perMileRate);
    lines.push(["Base journey (" + state.miles.toFixed(1) + " mi)", base]);
    var lf = (cfg.loadingAddOns && cfg.loadingAddOns[loading]) || 0;
    if (lf > 0) { lines.push([loading === "twoPersonCrew" ? "2-person crew" : "Driver helps", lf]); }
    if (drops > 0) { lines.push(["Extra drops × " + drops, drops * cfg.extraDropFee]); }
    if ($("calcCongestion").checked) { lines.push(["Central London Congestion Charge", cfg.londonCongestionCharge]); }
    if (state.collectionMiles > cfg.freeCollectionRadiusMiles) {
      lines.push(["Collection positioning (" + state.collectionMiles.toFixed(1) + " mi)", state.collectionFee]);
    }
    var sub = 0;
    for (var i = 0; i < lines.length; i++) { sub += lines[i][1]; }
    return { lines: lines, sub: sub };
  }

  function render() {
    var c = compute();
    var low = Math.round(c.sub);
    var high = Math.round(c.sub * 1.15);
    if (high < low) { high = low; }
    $("calcTotal").textContent = money(low) + " – " + money(high);
    var dist = "~" + state.miles.toFixed(1) + " road miles";
    if (state.minutes > 0) { dist += " · about " + state.minutes + " min drive"; }
    $("calcDistance").textContent = dist;
    var ul = $("calcLines"); ul.innerHTML = "";
    for (var i = 0; i < c.lines.length; i++) {
      var li = document.createElement("li");
      var a = document.createElement("span"); a.textContent = c.lines[i][0];
      var b = document.createElement("span"); b.textContent = money(c.lines[i][1]);
      li.appendChild(a); li.appendChild(b); ul.appendChild(li);
    }
    return { low: low, high: high };
  }

  function syncForm() {
    var drops = parseInt($("calcDrops").value, 10); if (!(drops > 0)) { drops = 0; }
    $("collection").value = $("calcFrom").value;
    $("delivery").value = $("calcTo").value;
    $("collectionLine").value = $("calcFromLine").value;
    $("deliveryLine").value = $("calcToLine").value;
    $("collectionTown").value = state.towns.from || "";
    $("deliveryTown").value = state.towns.to || "";
    $("preferredDate").value = $("calcDate").value;
    $("preferredTime").value = $("calcTime").value;
    $("jobType").value = radioVal("calcJobType") || "B2B Freight";
    $("loading").value = radioVal("calcLoading") || "kerbside";
    $("extraDrops").value = String(drops);
    $("congestion").checked = $("calcCongestion").checked;
  }

  /* ---------- map ---------- */
  function ensureMap() {
    if (map || typeof L === "undefined") { return map; }
    map = L.map("map", { scrollWheelZoom: false }).setView([52.5862, -2.1288], 9);
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 18,
      attribution: "&copy; OpenStreetMap contributors"
    }).addTo(map);
    return map;
  }

  function drawRoute(geometry, aLabel, bLabel) {
    if (!geometry || !geometry.length) { return; }
    $("mapWrap").classList.add("on");
    var m = ensureMap();
    if (!m) { return; }
    if (routeLine) { m.removeLayer(routeLine); }
    if (pinA) { m.removeLayer(pinA); }
    if (pinB) { m.removeLayer(pinB); }
    routeLine = L.polyline(geometry, { color: "#f5a623", weight: 5, opacity: 0.95 }).addTo(m);
    pinA = L.marker(geometry[0]).addTo(m).bindPopup("Collection: " + aLabel);
    pinB = L.marker(geometry[geometry.length - 1]).addTo(m).bindPopup("Delivery: " + bLabel);
    m.fitBounds(routeLine.getBounds(), { padding: [34, 34] });
    $("mapWrap").classList.add("on");
    setTimeout(function () { m.invalidateSize(); }, 180);
  }

  /* ---------- whatsapp ---------- */
  function waText() {
    var est = render();
    var drops = parseInt($("calcDrops").value, 10); if (!(drops > 0)) { drops = 0; }
    var parts = [
      "Hi Midline Courier, I'd like a quote.", "",
      "Collection: " + ($("calcFromLine").value || "") + " " + ($("calcFrom").value || ""),
      "Delivery: " + ($("calcToLine").value || "") + " " + ($("calcTo").value || ""),
      "Preferred date: " + ($("calcDate").value || "-") + " at " + ($("calcTime").value || "-"),
      "Job type: " + (radioVal("calcJobType") || "B2B Freight"),
      "Loading help: " + (radioVal("calcLoading") || "kerbside"),
      "Extra drops: " + drops,
      "Congestion Charge: " + ($("calcCongestion").checked ? "yes" : "no"),
      "Road miles: " + state.miles.toFixed(1),
      "Drive time: " + state.minutes + " min",
      "Collection positioning: " + state.collectionMiles.toFixed(1) + " mi",
      "Estimate: " + money(est.low) + " - " + money(est.high)
    ];
    var notes = $("notes").value.trim();
    if (notes) { parts.push("Notes: " + notes); }
    return parts.join(String.fromCharCode(10));
  }

  function refreshWa() {
    var link = $("waQuote");
    if (!link) { return; }
    link.href = "https://wa.me/" + cfg.whatsappDigits + "?text=" + encodeURIComponent(waText());
  }

  function update() { render(); syncForm(); refreshWa(); }

  /* ---------- route ---------- */
  function recalcRoute() {
    var from = $("calcFrom").value.trim(), to = $("calcTo").value.trim();
    var status = $("calcStatus");
    if (!from || !to) { setStatus(status, "Enter both a collection and a delivery postcode.", "err"); return; }
    var btn = $("calcBtn"); btn.disabled = true;
    setStatus(status, "Calculating your route…", "");
    fetch("/api/route", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from: from, to: to })
    })
      .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
      .then(function (o) {
        if (!o.ok) { throw new Error((o.body && o.body.error) || "Route lookup failed."); }
        state.miles = o.body.miles || state.miles;
        state.minutes = o.body.minutes || 0;
        state.collectionMiles = o.body.collectionMiles || 0;
        state.collectionFee = o.body.collectionFee || 0;
        setStatus(status, "Route applied — price updated.", "ok");
        $("chipMiles").textContent = state.miles.toFixed(1) + " miles";
        $("chipTime").textContent = "about " + state.minutes + " min";
        drawRoute(o.body.geometry, from, to);
        update();
      })
      .catch(function (e) {
        setStatus(status, e.message + " Price still shown from the standard estimate.", "err");
        update();
      })
      .then(function () { btn.disabled = false; });
  }

  /* ---------- submit ---------- */
  function submitQuote(ev) {
    ev.preventDefault();
    var form = $("quoteForm"), status = $("formStatus"), btn = $("submitBtn");

    var name = $("name").value.trim();
    var phone = $("phone").value.trim();
    var pc1 = $("collection").value.trim();
    var pc2 = $("delivery").value.trim();

    ["name", "phone", "collection", "delivery"].forEach(function (id) { $(id).classList.remove("bad"); });

    var problems = [];
    if (!name) { problems.push("your name"); $("name").classList.add("bad"); }
    if (!phone || phone.split(" ").join("").length < 10) { problems.push("a valid phone number"); $("phone").classList.add("bad"); }
    if (!pc1) { problems.push("the collection postcode"); $("collection").classList.add("bad"); }
    if (!pc2) { problems.push("the delivery postcode"); $("delivery").classList.add("bad"); }

    if (problems.length) {
      setStatus(status, "Please add " + problems.join(", ") + ".", "err");
      return;
    }

    var est = render();
    var data = new FormData(form);
    data.set("miles", state.miles.toFixed(1));
    data.set("minutes", String(state.minutes || 0));
    data.set("collectionMiles", state.collectionMiles.toFixed(1));
    data.set("collectionFee", money(state.collectionFee || 0));
    data.set("estimate", money(est.low) + " - " + money(est.high));
    data.set("congestion", $("calcCongestion").checked ? "yes" : "no");

    btn.disabled = true;
    setStatus(status, "Sending your quote request…", "");

    fetch("/api/quote", { method: "POST", body: data })
      .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
      .then(function (o) {
        if (!o.ok) { throw new Error((o.body && o.body.error) || "Something went wrong."); }
        setStatus(status, "Thanks " + name + " — your request is in. We'll come back with a confirmed price and slot.", "ok");
        var payRef = (o.body && o.body.ref) || '';
        if (payRef) {
          var oldPay = document.getElementById('payLink');
          if (oldPay) { oldPay.parentNode.removeChild(oldPay); }
          var payA = document.createElement('a');
          payA.id = 'payLink';
          payA.className = 'btn btn-dark';
          payA.style.marginTop = '12px';
          payA.href = '/pay/' + payRef + '?ref=' + payRef;
          payA.textContent = 'Pay booking deposit (' + payRef + ')';
          status.parentNode.insertBefore(payA, status.nextSibling);
        }
        form.reset();
        $("calcDate").value = leadDate();
        $("preferredDate").value = leadDate();
        update();
      })
      .catch(function (e) {
        setStatus(status, e.message + " Please use the WhatsApp button below instead.", "err");
        refreshWa();
      })
      .then(function () { btn.disabled = false; });
  }

  /* ---------- init ---------- */
  function init() {
    var d = leadDate();
    $("calcDate").value = d; $("calcDate").min = d;
    $("preferredDate").value = d; $("preferredDate").min = d;
    $("year").textContent = String(new Date().getFullYear());

    attachPostcode("calcFrom", "fromSuggest", "fromTown", "from", "calcFromLine", "fromAddrSuggest");
    attachPostcode("calcTo", "toSuggest", "toTown", "to", "calcToLine", "toAddrSuggest");

    $("calcBtn").addEventListener("click", recalcRoute);
    $("quoteForm").addEventListener("submit", submitQuote);

    var watch = ["calcDrops", "calcCongestion", "calcFrom", "calcTo", "calcFromLine", "calcToLine",
                 "calcDate", "calcTime", "notes"];
    for (var i = 0; i < watch.length; i++) {
      $(watch[i]).addEventListener("input", update);
      $(watch[i]).addEventListener("change", update);
    }

    var radios = document.querySelectorAll('input[name="calcJobType"], input[name="calcLoading"]');
    for (var j = 0; j < radios.length; j++) { radios[j].addEventListener("change", update); }

    update();
    recalcRoute();
  }

  try {
    if (document.readyState === "loading") { document.addEventListener("DOMContentLoaded", init); }
    else { init(); }
  } catch (e) {
    showError("The calculator could not start. Please call or WhatsApp " + cfg.phoneDisplay + " for a price.");
  }
})();
</script>
</body>
</html>`;
}

/* --------------------------- static files ------------------------- */

function robotsTxt() {
  return "User-agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: " + SITE_URL + "/sitemap.xml\n";
}

function sitemapXml() {
  const urls = ["<url><loc>" + SITE_URL + "/</loc><changefreq>weekly</changefreq><priority>1.0</priority></url>"];
  for (const a of AREAS) {
    urls.push("<url><loc>" + SITE_URL + "/" + a.slug + "</loc><changefreq>monthly</changefreq><priority>0.8</priority></url>");
  }
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
    urls.join("") +
    "</urlset>"
  );
}

/* ------------------------------ router ---------------------------- */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return new Response(renderPage(), {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "public, max-age=0, must-revalidate",
        },
      });
    }
    if (request.method === "GET") {
      const areaSlug = url.pathname.replace(/^\//, "");
      const area = AREAS.find((x) => x.slug === areaSlug);
      if (area) {
        return new Response(renderAreaPage(area), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=3600" } });
      }
    }
    if (request.method === "GET" && url.pathname === "/robots.txt") {
      return new Response(robotsTxt(), { headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    if (request.method === "GET" && url.pathname === "/sitemap.xml") {
      return new Response(sitemapXml(), { headers: { "content-type": "application/xml; charset=utf-8" } });
    }
    if (request.method === "GET" && url.pathname === "/api/address") {
      return handleAddress(request, env);
    }
    if (request.method === "POST" && url.pathname === "/api/route") {
      return handleRoute(request, env);
    }
    if (request.method === "POST" && url.pathname === "/api/quote") {
      return handleQuoteV2(request, env);
    }
    if (request.method === "POST" && url.pathname === "/api/booking") {
      return handleBooking(request, env);
    }
    if (request.method === "POST" && url.pathname.indexOf("/api/booking/") === 0 && url.pathname.slice(-8) === "/declare") {
      return handleDeclare(request, env, url.pathname.split("/")[3]);
    }
    if (request.method === "GET" && url.pathname.indexOf("/pay/") === 0) {
      const payRef = url.pathname.split("/")[2];
      let bk = await loadBooking(env, payRef);
      if (!bk) {
        const numId = Number(String(payRef).replace(/[^0-9]/g, "")) || 0;
        const row = numId ? await env.DB.prepare("SELECT * FROM quotes WHERE id = ?").bind(numId).first() : null;
        if (row) {
          const parts = String(row.guide_range || "").replace(/[^0-9.]/g, " ").trim().split(/\s+/);
          const lowV = Number(parts[0]) || 0;
          const highV = Number(parts[1]) || lowV;
          const totalP = Math.round(highV * 100);
          bk = {
            ref: "MC-" + String(row.id).padStart(3, "0"),
            name: row.name, phone: row.phone, email: row.email,
            collection: row.from_pc, delivery: row.to_pc,
            totalPence: totalP,
            depositPence: Math.round(totalP * 0.25),
            paidPence: 0,
            status: "awaiting_deposit"
          };
        }
      }
      return renderPayPage(bk);
    }
    if (request.method === "GET" && url.pathname === "/admin") {
      return renderAdmin(env, url.searchParams.get("key") || "");
    }
    if (request.method === "POST" && url.pathname === "/api/admin/deposit") {
      return adminAction(request, env, "Deposit paid", "deposit");
    }
    if (request.method === "POST" && url.pathname === "/api/invoice") {
      return handleInvoice(request, env);
    }
    if (request.method === "POST" && url.pathname === "/api/admin/complete") {
      return adminAction(request, env, "Complete", "final");
    }
    return new Response("Not Found", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  },
};

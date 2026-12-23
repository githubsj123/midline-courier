/**
 * Midline Courier — single-file Cloudflare Worker
 * Pre-booked LWB High-Top Courier & Man & Van — Wolverhampton, West Midlands, UK-wide.
 *
 * Routes:
 *   GET  /            -> marketing + quote page
 *   GET  /robots.txt  -> crawler rules
 *   GET  /sitemap.xml -> sitemap
 *   POST /api/route   -> { from, to } -> { miles, minutes, collectionMiles, collectionFee }
 *   POST /api/quote   -> multipart/form-data -> emails the quote request via Resend
 *   *                 -> 404
 *
 * Secrets (Worker secrets — never sent to the browser):
 *   ORS_API_KEY, RESEND_API_KEY, QUOTE_FROM_EMAIL, QUOTE_TO_EMAIL
 */

/* ------------------------------------------------------------------ *
 * WORKER_CONFIG — the single place to edit pricing and contact details.
 * Serialised into the client script so the calculator stays in sync.
 * ------------------------------------------------------------------ */
const WORKER_CONFIG = {
  basePostcode: "WV1 1AA",
  freeCollectionRadiusMiles: 25,
  deadheadRatePerMile: 0.9,
  minimumCharge: 65,
  perMileRate: 1.65,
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
const METRES_PER_MILE = 1609.344;

/* ----------------------------- helpers ---------------------------- */

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function cleanPostcode(value) {
  return String(value || "").replace(/\s+/g, "").toUpperCase();
}

async function geocodePostcode(postcode) {
  const cleaned = cleanPostcode(postcode);
  if (!cleaned) throw new Error("A postcode is required.");

  const res = await fetch(
    "https://api.postcodes.io/postcodes/" + encodeURIComponent(cleaned),
    { headers: { accept: "application/json" } }
  );

  if (!res.ok) {
    throw new Error("We could not find the postcode " + String(postcode).trim() + ".");
  }

  const data = await res.json();
  const result = data && data.result;
  if (
    !result ||
    typeof result.longitude !== "number" ||
    typeof result.latitude !== "number"
  ) {
    throw new Error("We could not find the postcode " + String(postcode).trim() + ".");
  }

  return [result.longitude, result.latitude];
}

async function drivingRoute(coordinates, env) {
  if (!env.ORS_API_KEY) {
    throw new Error("Routing is not configured on this Worker.");
  }

  const res = await fetch(
    "https://api.heigit.org/openrouteservice/v2/directions/driving-car/json",
    {
      method: "POST",
      headers: {
        Authorization: env.ORS_API_KEY,
        "Content-Type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ coordinates }),
    }
  );

  if (!res.ok) {
    throw new Error("The routing service could not calculate this journey.");
  }

  const data = await res.json();
  const summary = data && data.routes && data.routes[0] && data.routes[0].summary;
  if (!summary || typeof summary.distance !== "number") {
    throw new Error("The routing service could not calculate this journey.");
  }

  return {
    miles: summary.distance / METRES_PER_MILE,
    minutes: (summary.duration || 0) / 60,
  };
}

/* --------------------------- POST /api/route ---------------------- */

async function handleRoute(request, env) {
  let payload;
  try {
    payload = await request.json();
  } catch {
    return json({ error: "Expected a JSON body with { from, to }." }, 400);
  }

  const from = payload && payload.from;
  const to = payload && payload.to;

  if (!cleanPostcode(from) || !cleanPostcode(to)) {
    return json({ error: "Both a collection and a delivery postcode are required." }, 400);
  }

  try {
    const [start, collection] = await Promise.all([
      geocodePostcode(WORKER_CONFIG.basePostcode),
      geocodePostcode(from),
    ]);
    const destination = await geocodePostcode(to);

    const [positioning, journey] = await Promise.all([
      drivingRoute([start, collection], env),
      drivingRoute([collection, destination], env),
    ]);

    const collectionMiles = positioning.miles;
    const chargeableMiles = Math.max(
      0,
      collectionMiles - WORKER_CONFIG.freeCollectionRadiusMiles
    );
    const collectionFee = chargeableMiles * WORKER_CONFIG.deadheadRatePerMile;

    return json({
      miles: Math.round(journey.miles * 10) / 10,
      minutes: Math.round(journey.minutes),
      collectionMiles: Math.round(collectionMiles * 10) / 10,
      collectionFee: Math.round(collectionFee * 100) / 100,
    });
  } catch (error) {
    return json({ error: error.message || "Route calculation failed." }, 502);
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

  const field = (key) => {
    const value = form.get(key);
    return typeof value === "string" ? value.trim() : "";
  };

  const name = field("name");
  const phone = field("phone");
  const email = field("email");

  if (!name || !phone) {
    return json({ error: "A name and a contact phone number are required." }, 400);
  }

  const collection = field("collection");
  const delivery = field("delivery");
  const subject =
    "Quote request — " +
    (collection || "collection TBC") +
    " to " +
    (delivery || "delivery TBC");

  const lines = [
    "New quote request from the Midline Courier website.",
    "",
    "Name: " + name,
    "Phone: " + phone,
    "Email: " + (email || "not supplied"),
    "",
    "Collection postcode: " + (collection || "not supplied"),
    "Delivery postcode: " + (delivery || "not supplied"),
    "Preferred date: " + (field("preferredDate") || "not supplied"),
    "Preferred time: " + (field("preferredTime") || "not supplied"),
    "",
    "Job type: " + (field("jobType") || "not supplied"),
    "Loading help: " + (field("loading") || "not supplied"),
    "Extra drops: " + (field("extraDrops") || "0"),
    "Central London Congestion Charge: " + (field("congestion") || "no"),
    "",
    "Road miles: " + (field("miles") || "not calculated"),
    "Estimated drive time (minutes): " + (field("minutes") || "not calculated"),
    "Collection positioning miles: " + (field("collectionMiles") || "0"),
    "Collection positioning fee: " + (field("collectionFee") || "£0"),
    "Indicative estimate: " + (field("estimate") || "not calculated"),
    "",
    "Notes:",
    field("notes") || "(none)",
    "",
    "Sent from midlinecourier.co.uk",
  ];

  let res;
  try {
    res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + env.RESEND_API_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: env.QUOTE_FROM_EMAIL,
        to: [env.QUOTE_TO_EMAIL],
        subject,
        text: lines.join("\n"),
      }),
    });
  } catch {
    return json(
      { error: "We could not reach the email service. Please use WhatsApp instead." },
      502
    );
  }

  if (!res.ok) {
    let detail = "";
    try {
      detail = await res.text();
    } catch {
      detail = "";
    }
    return json(
      {
        error: "Resend " + res.status + ": " + detail.slice(0, 160),
        detail: detail.slice(0, 500),
      },
      502
    );
  }

  return json({ ok: true });
}

/* ------------------------------- page ----------------------------- */

function renderPage() {
  const cfg = WORKER_CONFIG;
  const telHref = "tel:" + String(cfg.phoneDisplay).replace(/[^\d+]/g, "");
  const waHref = "https://wa.me/" + cfg.whatsappDigits;

  const structuredData = {
    "@context": "https://schema.org",
    "@type": "MovingCompany",
    name: "Midline Courier",
    url: SITE_URL + "/",
    telephone: "+" + cfg.whatsappDigits,
    email: cfg.email,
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
    openingHoursSpecification: {
      "@type": "OpeningHoursSpecification",
      dayOfWeek: [
        "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday",
      ],
      opens: "07:00",
      closes: "20:00",
    },
  };

  return `<!DOCTYPE html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>LWB High-Top Courier &amp; Man &amp; Van Wolverhampton | Midline Courier</title>
<meta name="description" content="Pre-booked long-wheelbase high-top courier and man &amp; van in Wolverhampton. West Midlands same-day and UK-wide runs. Hire-and-reward and goods-in-transit insurance held. Book 48 hours ahead.">
<meta name="theme-color" content="#0b1b2b">
<link rel="canonical" href="${SITE_URL}/">
<link rel="icon" href="data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20viewBox='0%200%2064%2064'%3E%3Crect%20width='64'%20height='64'%20rx='12'%20fill='%230b1b2b'/%3E%3Cpath%20d='M14%2046V18h7l11%2015%2011-15h7v28h-7V30l-11%2015-11-15v16z'%20fill='%23f5a623'/%3E%3C/svg%3E">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Midline Courier">
<meta property="og:title" content="LWB High-Top Courier &amp; Man &amp; Van in Wolverhampton">
<meta property="og:description" content="Pre-booked LWB high-top courier and man &amp; van. West Midlands and UK-wide runs. Hire-and-reward and goods-in-transit insurance held.">
<meta property="og:url" content="${SITE_URL}/">
<meta property="og:locale" content="en_GB">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="LWB High-Top Courier &amp; Man &amp; Van in Wolverhampton">
<meta name="twitter:description" content="Pre-booked LWB high-top courier and man &amp; van. West Midlands and UK-wide runs.">
<meta name="robots" content="index, follow">
<script type="application/ld+json">${JSON.stringify(structuredData)}</script>
<style>
  :root{
    --ink:#0b1b2b;--ink-soft:#1d3348;--paper:#fff;--wash:#f4f6f9;--line:#dde4ec;
    --accent:#f5a623;--accent-dark:#c9820c;--good:#1f7a4d;--bad:#b3261e;--radius:14px;
  }
  *{box-sizing:border-box}
  html{-webkit-text-size-adjust:100%;scroll-behavior:smooth}
  body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;
    color:var(--ink);background:var(--paper);line-height:1.55;padding-bottom:92px}
  h1,h2,h3{line-height:1.2;margin:0 0 .5rem}
  h1{font-size:1.6rem;letter-spacing:-.02em}
  h2{font-size:1.3rem}
  h3{font-size:1.02rem}
  p{margin:0 0 .85rem}
  a{color:var(--ink-soft)}
  .wrap{max-width:980px;margin:0 auto;padding:0 16px}
  .site-head{background:var(--ink);color:#fff;padding:14px 0}
  .site-head .wrap{display:flex;align-items:center;justify-content:space-between;gap:12px}
  .brand{font-weight:800;letter-spacing:-.02em;font-size:1.05rem}
  .brand span{color:var(--accent)}
  .head-contact{font-size:.82rem;text-align:right;color:#c8d4e2}
  .head-contact a{color:#fff;text-decoration:none;font-weight:700}
  .hero{background:linear-gradient(180deg,var(--ink) 0%,var(--ink-soft) 100%);color:#fff;padding:28px 0 32px}
  .hero h1{font-size:1.65rem}
  .hero p{color:#cfdae6;font-size:.98rem}
  .pill{display:inline-block;background:rgba(245,166,35,.16);color:var(--accent);
    border:1px solid rgba(245,166,35,.45);border-radius:999px;padding:5px 12px;
    font-size:.78rem;font-weight:700;margin-bottom:14px}
  .hero-cta{display:flex;gap:10px;flex-wrap:wrap;margin-top:18px}
  .trust{display:flex;gap:8px;flex-wrap:wrap;margin-top:18px;padding:0;list-style:none}
  .trust li{font-size:.76rem;color:#cfdae6;border:1px solid rgba(255,255,255,.22);
    border-radius:999px;padding:5px 11px}
  .btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;
    padding:13px 18px;border-radius:999px;font-weight:700;font-size:.95rem;
    text-decoration:none;border:1px solid transparent;cursor:pointer;font-family:inherit}
  .btn:active{transform:translateY(1px)}
  .btn-call{background:var(--accent);color:#20160a}
  .btn-wa{background:#1faa54;color:#fff}
  .btn-primary{background:var(--ink);color:#fff;width:100%}
  .btn-primary[disabled]{opacity:.6;cursor:progress}
  section{padding:28px 0;border-bottom:1px solid var(--line)}
  section:last-of-type{border-bottom:0}
  .card{background:var(--paper);border:1px solid var(--line);border-radius:var(--radius);
    padding:16px;box-shadow:0 1px 2px rgba(11,27,43,.04)}
  .muted{color:#5b6b7c;font-size:.88rem}
  .field{margin-bottom:14px}
  .field label{display:block;font-size:.82rem;font-weight:700;margin-bottom:6px}
  input[type=text],input[type=tel],input[type=email],input[type=date],input[type=time],
  input[type=number],textarea,select{width:100%;padding:12px;border:1px solid var(--line);
    border-radius:10px;font-size:1rem;font-family:inherit;color:var(--ink);background:#fff}
  input:focus,textarea:focus,select:focus{outline:2px solid var(--accent);outline-offset:1px;border-color:var(--accent)}
  textarea{min-height:88px;resize:vertical}
  .row{display:grid;gap:12px}
  @media(min-width:640px){.row.two{grid-template-columns:1fr 1fr}}
  .seg{display:grid;gap:8px;grid-template-columns:1fr}
  @media(min-width:520px){.seg.three{grid-template-columns:repeat(3,1fr)}}
  .seg label{display:block;margin:0}
  .seg input{position:absolute;opacity:0;width:0;height:0}
  .seg span{display:block;text-align:center;padding:11px 8px;border:1px solid var(--line);
    border-radius:10px;font-size:.86rem;font-weight:600;background:#fff;cursor:pointer}
  .seg input:checked + span{background:var(--ink);color:#fff;border-color:var(--ink)}
  .seg input:focus-visible + span{outline:2px solid var(--accent);outline-offset:2px}
  .check{display:flex;gap:10px;align-items:flex-start;font-size:.9rem}
  .check input{width:20px;height:20px;margin-top:2px;flex:0 0 auto;accent-color:var(--ink)}
  .estimate{background:var(--wash);border:1px solid var(--line);border-radius:var(--radius);
    padding:14px;margin-top:6px}
  .estimate-total{display:flex;align-items:baseline;justify-content:space-between;gap:10px;margin-bottom:10px}
  .estimate-total strong{font-size:1.5rem;letter-spacing:-.02em}
  .lines{list-style:none;margin:0;padding:0;font-size:.88rem}
  .lines li{display:flex;justify-content:space-between;gap:12px;padding:5px 0;border-top:1px dashed var(--line)}
  .lines li:first-child{border-top:0}
  .lines li span:last-child{font-variant-numeric:tabular-nums;font-weight:600;white-space:nowrap}
  .notice{background:#fff8e9;border:1px solid #f0d9a8;border-radius:10px;padding:12px;
    font-size:.85rem;color:#5a4415}
  .notice strong{color:#3d2d09}
  .status{font-size:.9rem;margin-top:10px;min-height:1.2em}
  .status.ok{color:var(--good);font-weight:600}
  .status.err{color:var(--bad);font-weight:600}
  #jsError{display:none;background:#fdecea;border:1px solid #f5c6c2;color:#7a1c16;
    border-radius:10px;padding:12px;font-size:.88rem;margin:12px 0}
  ul.plain{margin:0 0 .85rem;padding-left:1.15rem;font-size:.93rem}
  ul.plain li{margin-bottom:.4rem}
  .grid{display:grid;gap:12px}
  @media(min-width:640px){.grid.three{grid-template-columns:repeat(3,1fr)}}
  .tile{border:1px solid var(--line);border-radius:var(--radius);padding:14px;background:#fff}
  .tile h3{margin-bottom:.35rem}
  .tile p{font-size:.88rem;color:#5b6b7c;margin:0}
  .capacity{border:1px solid var(--line);border-radius:var(--radius);overflow:hidden}
  .capacity table{width:100%;border-collapse:collapse;font-size:.9rem}
  .capacity th,.capacity td{text-align:left;padding:10px 12px;border-bottom:1px solid var(--line)}
  .capacity th{background:var(--wash);font-size:.78rem;text-transform:uppercase;
    letter-spacing:.04em;color:#5b6b7c}
  .capacity tr:last-child td{border-bottom:0}
  details{border:1px solid var(--line);border-radius:10px;padding:12px;background:#fff;margin-bottom:10px}
  details summary{cursor:pointer;font-weight:700;font-size:.92rem}
  details[open] summary{margin-bottom:10px}
  details p,details ul{font-size:.86rem}
  footer{background:var(--ink);color:#a9bccd;padding:26px 0 34px;font-size:.85rem}
  footer a{color:#fff}
  footer .brand{color:#fff;margin-bottom:8px}
  .sticky-bar{position:fixed;left:0;right:0;bottom:0;z-index:50;display:grid;
    grid-template-columns:1fr 1fr;gap:10px;padding:10px 12px calc(10px + env(safe-area-inset-bottom));
    background:rgba(11,27,43,.97);border-top:1px solid rgba(255,255,255,.12)}
  .sticky-bar .btn{width:100%;padding:14px 10px}
  @media(min-width:820px){.sticky-bar{display:none}body{padding-bottom:0}.hero h1{font-size:2.2rem}}
</style>
</head>
<body>

<header class="site-head">
  <div class="wrap">
    <div class="brand">Midline<span>Courier</span></div>
    <div class="head-contact">Wolverhampton &middot; West Midlands<br><a href="${telHref}">${cfg.phoneDisplay}</a></div>
  </div>
</header>

<div class="hero">
  <div class="wrap">
    <div class="pill">Pre-booked &middot; ${cfg.defaultLeadHours} hours' notice</div>
    <h1>Pre-booked LWB High-Top Courier &amp; Man &amp; Van in Wolverhampton</h1>
    <p>Long-wheelbase, high-top van work across the West Midlands and UK-wide runs. Give us ${cfg.defaultLeadHours} hours' notice and we plan the load, the route and the crew around your job.</p>
    <div class="hero-cta">
      <a class="btn btn-call" href="${telHref}">Call ${cfg.phoneDisplay}</a>
      <a class="btn btn-wa" href="${waHref}" rel="noopener">WhatsApp us</a>
    </div>
    <ul class="trust">
      <li>Hire &amp; reward licence</li>
      <li>Goods-in-transit insured</li>
      <li>West Midlands &amp; UK-wide</li>
      <li>Fixed price before we load</li>
    </ul>
  </div>
</div>

<div class="wrap"><div id="jsError" role="alert"></div></div>

<section id="calculator">
  <div class="wrap">
    <h2>Get your price</h2>
    <p class="muted">Enter your postcodes and the price updates instantly. No account, no waiting for a callback.</p>

    <div class="card">
      <div class="row two">
        <div class="field">
          <label for="calcFrom">Collection postcode</label>
          <input id="calcFrom" type="text" value="WV1 1AA" autocomplete="postal-code">
        </div>
        <div class="field">
          <label for="calcTo">Delivery postcode</label>
          <input id="calcTo" type="text" value="B1 1BB" autocomplete="postal-code">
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
          <label><input type="radio" name="calcLoading" value="driverHelps"><span>Driver helps +£${cfg.loadingAddOns.driverHelps}</span></label>
          <label><input type="radio" name="calcLoading" value="twoPersonCrew"><span>2-person crew +£${cfg.loadingAddOns.twoPersonCrew}</span></label>
        </div>
      </div>

      <div class="row two">
        <div class="field">
          <label for="calcDrops">Extra drops (£${cfg.extraDropFee} each)</label>
          <input id="calcDrops" type="number" min="0" max="10" step="1" value="0" inputmode="numeric">
        </div>
        <div class="field">
          <label>Central London</label>
          <label class="check" for="calcCongestion">
            <input id="calcCongestion" type="checkbox">
            <span>Congestion Charge applies (+£${cfg.londonCongestionCharge})</span>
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

      <button class="btn btn-primary" id="calcBtn" type="button">Recalculate exact route</button>
      <div class="status" id="calcStatus" role="status" aria-live="polite"></div>

      <div class="estimate" aria-live="polite">
        <div class="estimate-total">
          <span class="muted" id="calcDistance">~16.5 road miles</span>
          <strong id="calcTotal">£65 &ndash; £75</strong>
        </div>
        <ul class="lines" id="calcLines"></ul>
      </div>

      <p class="muted" style="margin-top:12px">
        Collection positioning is charged at £${cfg.deadheadRatePerMile.toFixed(2)}/mile only on miles beyond
        ${cfg.freeCollectionRadiusMiles} from ${cfg.basePostcode}. Tolls, parking and waiting time after
        ${cfg.freeWaitingMinutes} free minutes (£${cfg.waitingRatePerHour}/hour) are billed separately.
        Ferry crossings, Northern Ireland and the Scottish islands are priced manually on request.
      </p>
    </div>
  </div>
</section>

<section id="services">
  <div class="wrap">
    <h2>What we move</h2>
    <div class="grid three">
      <div class="tile"><h3>B2B freight</h3><p>Pallets, stock transfers and machinery parts between Midlands units, with proof of delivery.</p></div>
      <div class="tile"><h3>Man &amp; van</h3><p>Flat-pack furniture, appliances and house moves with a driver who helps, not just drives.</p></div>
      <div class="tile"><h3>Long-distance</h3><p>Planned UK-wide runs. One van, one driver, one price — no relay handovers.</p></div>
    </div>
  </div>
</section>

<section id="book">
  <div class="wrap">
    <h2>Request your quote</h2>
    <p class="muted">Send the details and we confirm the price and the slot. Pre-booking is ${cfg.defaultLeadHours} hours minimum.</p>

    <form class="card" id="quoteForm" novalidate>
      <div class="row two">
        <div class="field">
          <label for="name">Name</label>
          <input id="name" name="name" type="text" autocomplete="name" required>
        </div>
        <div class="field">
          <label for="phone">Phone</label>
          <input id="phone" name="phone" type="tel" autocomplete="tel" required>
        </div>
      </div>

      <div class="field">
        <label for="email">Email (optional)</label>
        <input id="email" name="email" type="email" autocomplete="email">
      </div>

      <div class="row two">
        <div class="field">
          <label for="collection">Collection postcode</label>
          <input id="collection" name="collection" type="text" autocomplete="postal-code">
        </div>
        <div class="field">
          <label for="delivery">Delivery postcode</label>
          <input id="delivery" name="delivery" type="text" autocomplete="postal-code">
        </div>
      </div>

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
            <option>B2B Freight</option>
            <option>Man &amp; Van</option>
            <option>Long-Distance</option>
          </select>
        </div>
        <div class="field">
          <label for="loading">Loading help</label>
          <select id="loading" name="loading">
            <option value="kerbside">Kerbside</option>
            <option value="driverHelps">Driver helps (+£${cfg.loadingAddOns.driverHelps})</option>
            <option value="twoPersonCrew">2-person crew (+£${cfg.loadingAddOns.twoPersonCrew})</option>
          </select>
        </div>
      </div>

      <div class="row two">
        <div class="field">
          <label for="extraDrops">Extra drops (£${cfg.extraDropFee} each)</label>
          <input id="extraDrops" name="extraDrops" type="number" min="0" max="10" step="1" value="0" inputmode="numeric">
        </div>
        <div class="field">
          <label>Central London</label>
          <label class="check" for="congestion">
            <input id="congestion" name="congestion" type="checkbox" value="yes">
            <span>Congestion Charge applies (+£${cfg.londonCongestionCharge})</span>
          </label>
        </div>
      </div>

      <div class="field">
        <label for="notes">Job notes</label>
        <textarea id="notes" name="notes" placeholder="What are we moving? Dimensions, weight, access, stairs, parking restrictions, timings."></textarea>
      </div>

      <button class="btn btn-primary" id="submitBtn" type="submit">Send quote request</button>
      <div class="status" id="formStatus" role="status" aria-live="polite"></div>

      <p class="muted" style="margin-top:14px">Prefer to talk it through? Send the same details straight to us on WhatsApp.</p>
      <a id="waQuote" class="btn btn-wa" style="width:100%" href="${waHref}" rel="noopener">Send Quote on WhatsApp</a>
      <p class="muted" style="margin-top:10px">Bulky-item photos can be attached directly in WhatsApp — that's usually the fastest way to an accurate price.</p>
    </form>
  </div>
</section>

<section id="capacity">
  <div class="wrap">
    <h2>LWB High-Top capacity</h2>
    <p class="muted">A long-wheelbase high-top van carries more than a standard panel van — and takes taller loads standing up.</p>

    <!-- EDITABLE: LWB High-Top capacity. Change the figures in this table to match your van. -->
    <div class="capacity">
      <table>
        <thead><tr><th>Dimension</th><th>Capacity</th></tr></thead>
        <tbody>
          <tr><td>Load length</td><td>Approx. 4.0 m</td></tr>
          <tr><td>Load width</td><td>Approx. 1.75 m</td></tr>
          <tr><td>Internal height</td><td>Approx. 1.9 m (stand-up)</td></tr>
          <tr><td>Payload</td><td>Approx. 1,200&ndash;1,400 kg</td></tr>
          <tr><td>Volume</td><td>Approx. 13&ndash;15 m&sup3;</td></tr>
          <tr><td>Typical loads</td><td>Pallets, flat-pack furniture, appliances, shop fittings, event kit, machinery parts</td></tr>
        </tbody>
      </table>
    </div>
    <p class="muted" style="margin-top:10px">Not sure it fits? Send the dimensions on WhatsApp and we'll tell you straight.</p>
  </div>
</section>

<section id="coverage">
  <div class="wrap">
    <h2>Where we cover</h2>
    <ul class="plain">
      <li><strong>Wolverhampton</strong> — our base. Collections and deliveries across the borough.</li>
      <li><strong>West Midlands</strong> — Birmingham, Dudley, Walsall, Sandwell, Solihull, Coventry and the surrounding towns.</li>
      <li><strong>UK-wide runs</strong> — pre-booked long-distance work, planned around your date.</li>
    </ul>
    <div class="notice">
      <strong>Priced manually on request:</strong> ferry crossings, Northern Ireland and the Scottish islands.
      Tolls, parking and waiting time after ${cfg.freeWaitingMinutes} free minutes (£${cfg.waitingRatePerHour}/hour) are billed separately.
    </div>
  </div>
</section>

<section id="payments">
  <div class="wrap">
    <h2>Payment &amp; insurance</h2>
    <ul class="plain">
      <li>Hire-and-reward licence held, with goods-in-transit insurance in place.</li>
      <li>Domestic jobs: 25%&ndash;50% deposit to secure the booking, with the balance due on loading.</li>
      <li>First-time B2B customers: 100% upfront.</li>
      <li>Free cancellation and free changes with 24+ hours' notice.</li>
    </ul>
    <p class="muted">Questions about invoicing or account terms? Email <a href="mailto:${cfg.email}">${cfg.email}</a>.</p>
  </div>
</section>

<section id="faq">
  <div class="wrap">
    <h2>Common questions</h2>
    <details><summary>How much notice do you need?</summary><p>At least ${cfg.defaultLeadHours} hours. This is a pre-booked service, not an on-demand one — that's how we keep the price fixed and the van available.</p></details>
    <details><summary>Is the price on this page the final price?</summary><p>It's a working estimate based on road miles and the options you pick. We confirm the final figure before we load, and it doesn't change afterwards unless the job itself changes.</p></details>
    <details><summary>What isn't included?</summary><p>Tolls, parking, waiting time beyond ${cfg.freeWaitingMinutes} free minutes (£${cfg.waitingRatePerHour}/hour), and ferry crossings. Northern Ireland and the Scottish islands are quoted manually.</p></details>
    <details><summary>Are you insured?</summary><p>Yes — hire-and-reward licence held, with goods-in-transit insurance in place.</p></details>
    <details><summary>Can I cancel?</summary><p>Free cancellation and free changes with 24+ hours' notice.</p></details>
  </div>
</section>

<footer>
  <div class="wrap">
    <div class="brand">Midline<span style="color:var(--accent)">Courier</span></div>
    <p>Pre-booked LWB high-top courier &amp; man &amp; van. Based in Wolverhampton, covering the West Midlands and UK-wide runs.</p>
    <p>
      <a href="${telHref}">${cfg.phoneDisplay}</a> &middot;
      <a href="${waHref}" rel="noopener">WhatsApp</a> &middot;
      <a href="mailto:${cfg.email}">${cfg.email}</a>
    </p>
    <details>
      <summary>Privacy Policy</summary>
      <p>We collect only what we need to quote and run your job: your name, phone number, email address, collection and delivery postcodes, preferred date and time, and any notes you send us.</p>
      <ul class="plain">
        <li>Your details are used to prepare your quote, arrange the job and keep you updated. We do not sell your data.</li>
        <li>Quote requests are emailed to us through a transactional email provider. Postcode lookups are sent to a public postcode service and route calculations to a routing service — in both cases only the postcodes, never your name or contact details.</li>
        <li>We keep job records only as long as needed for accounting, insurance and legal obligations.</li>
        <li>You can ask us to correct or delete your details at any time by emailing <a href="mailto:${cfg.email}">${cfg.email}</a>.</li>
      </ul>
    </details>
    <p style="margin-top:16px">&copy; <span id="year">2026</span> Midline Courier. All rights reserved.</p>
  </div>
</footer>

<div class="sticky-bar">
  <a class="btn btn-call" href="${telHref}">Call</a>
  <a class="btn btn-wa" href="${waHref}" rel="noopener">WhatsApp</a>
</div>

<script>
var WORKER_CONFIG = ${JSON.stringify(cfg)};
</script>
<script>
(function () {
  "use strict";

  var cfg = window.WORKER_CONFIG || {};
  var state = { miles: 16.5, minutes: 0, collectionMiles: 0, collectionFee: 0 };

  function $(id) { return document.getElementById(id); }
  function money(n) {
    var v = Math.round(n * 100) / 100;
    return "\u00a3" + (v % 1 === 0 ? String(v) : v.toFixed(2));
  }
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
  function showError(msg) {
    var box = $("jsError");
    if (!box) { return; }
    box.style.display = "block";
    box.textContent = msg;
  }
  function setStatus(node, msg, kind) {
    if (!node) { return; }
    node.textContent = msg || "";
    node.className = "status" + (kind ? " " + kind : "");
  }

  function compute() {
    var loading = radioVal("calcLoading") || "kerbside";
    var drops = parseInt($("calcDrops").value, 10);
    if (!(drops > 0)) { drops = 0; }
    var congestion = $("calcCongestion").checked;
    var lines = [];

    var base = Math.max(cfg.minimumCharge, state.miles * cfg.perMileRate);
    lines.push(["Base journey (" + state.miles.toFixed(1) + " mi)", base]);

    var loadingFee = (cfg.loadingAddOns && cfg.loadingAddOns[loading]) || 0;
    if (loadingFee > 0) {
      lines.push([loading === "twoPersonCrew" ? "2-person crew" : "Driver helps", loadingFee]);
    }
    if (drops > 0) { lines.push(["Extra drops \u00d7 " + drops, drops * cfg.extraDropFee]); }
    if (congestion) { lines.push(["Central London Congestion Charge", cfg.londonCongestionCharge]); }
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
    var high = Math.ceil((c.sub * 1.15) / 5) * 5;
    if (high < low) { high = low; }

    $("calcTotal").textContent = money(low) + " \u2013 " + money(high);

    var dist = "~" + state.miles.toFixed(1) + " road miles";
    if (state.minutes > 0) { dist += " \u00b7 ~" + state.minutes + " min drive"; }
    $("calcDistance").textContent = dist;

    var ul = $("calcLines");
    ul.innerHTML = "";
    for (var i = 0; i < c.lines.length; i++) {
      var li = document.createElement("li");
      var a = document.createElement("span");
      a.textContent = c.lines[i][0];
      var b = document.createElement("span");
      b.textContent = money(c.lines[i][1]);
      li.appendChild(a);
      li.appendChild(b);
      ul.appendChild(li);
    }
    return { low: low, high: high };
  }

  function syncForm() {
    var loading = radioVal("calcLoading") || "kerbside";
    var job = radioVal("calcJobType") || "B2B Freight";
    var drops = parseInt($("calcDrops").value, 10);
    if (!(drops > 0)) { drops = 0; }

    $("collection").value = $("calcFrom").value;
    $("delivery").value = $("calcTo").value;
    $("preferredDate").value = $("calcDate").value;
    $("preferredTime").value = $("calcTime").value;
    $("jobType").value = job;
    $("loading").value = loading;
    $("extraDrops").value = String(drops);
    $("congestion").checked = $("calcCongestion").checked;
  }

  function waText() {
    var est = render();
    var loading = radioVal("calcLoading") || "kerbside";
    var job = radioVal("calcJobType") || "B2B Freight";
    var drops = parseInt($("calcDrops").value, 10);
    if (!(drops > 0)) { drops = 0; }

    var parts = [
      "Hi Midline Courier, I'd like a quote.",
      "",
      "Collection: " + ($("calcFrom").value || "-"),
      "Delivery: " + ($("calcTo").value || "-"),
      "Preferred date: " + ($("calcDate").value || "-") + " at " + ($("calcTime").value || "-"),
      "Job type: " + job,
      "Loading help: " + loading,
      "Extra drops: " + drops,
      "Congestion Charge: " + ($("calcCongestion").checked ? "yes" : "no"),
      "Road miles: " + state.miles.toFixed(1),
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

  function update() {
    render();
    syncForm();
    refreshWa();
  }

  function recalcRoute() {
    var from = $("calcFrom").value.trim();
    var to = $("calcTo").value.trim();
    var status = $("calcStatus");

    if (!from || !to) {
      setStatus(status, "Enter both a collection and a delivery postcode.", "err");
      return;
    }

    var btn = $("calcBtn");
    btn.disabled = true;
    setStatus(status, "Calculating exact route\u2026", "");

    fetch("/api/route", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ from: from, to: to })
    })
      .then(function (res) {
        return res.json().then(function (body) { return { ok: res.ok, body: body }; });
      })
      .then(function (out) {
        if (!out.ok) { throw new Error((out.body && out.body.error) || "Route lookup failed."); }
        state.miles = out.body.miles || state.miles;
        state.minutes = out.body.minutes || 0;
        state.collectionMiles = out.body.collectionMiles || 0;
        state.collectionFee = out.body.collectionFee || 0;
        setStatus(status, "Exact route applied.", "ok");
        update();
      })
      .catch(function (err) {
        setStatus(status, err.message + " Price is still shown using the standard estimate.", "err");
        update();
      })
      .then(function () { btn.disabled = false; });
  }

  function submitQuote(event) {
    event.preventDefault();
    var form = $("quoteForm");
    var status = $("formStatus");
    var btn = $("submitBtn");

    var name = $("name").value.trim();
    var phone = $("phone").value.trim();
    if (!name || !phone) {
      setStatus(status, "Please add your name and a contact phone number.", "err");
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
    setStatus(status, "Sending your quote request\u2026", "");

    fetch("/api/quote", { method: "POST", body: data })
      .then(function (res) {
        return res.json().then(function (body) { return { ok: res.ok, body: body }; });
      })
      .then(function (out) {
        if (!out.ok) { throw new Error((out.body && out.body.error) || "Something went wrong."); }
        setStatus(status, "Thanks " + name + " \u2014 your request is in. We'll come back with a confirmed price.", "ok");
        form.reset();
        $("calcDate").value = leadDate();
        $("preferredDate").value = leadDate();
        update();
      })
      .catch(function (err) {
        setStatus(status, err.message + " Please use the WhatsApp button below instead.", "err");
        refreshWa();
      })
      .then(function () { btn.disabled = false; });
  }

  function init() {
    var d = leadDate();
    $("calcDate").value = d;
    $("calcDate").min = d;
    $("preferredDate").value = d;
    $("preferredDate").min = d;
    $("year").textContent = String(new Date().getFullYear());

    $("calcBtn").addEventListener("click", recalcRoute);
    $("quoteForm").addEventListener("submit", submitQuote);

    var watch = ["calcDrops", "calcCongestion", "calcFrom", "calcTo", "calcDate", "calcTime", "notes"];
    for (var i = 0; i < watch.length; i++) {
      $(watch[i]).addEventListener("input", update);
      $(watch[i]).addEventListener("change", update);
    }

    var radios = document.querySelectorAll('input[name="calcJobType"], input[name="calcLoading"]');
    for (var j = 0; j < radios.length; j++) {
      radios[j].addEventListener("change", update);
    }

    update();
    recalcRoute();
  }

  try {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", init);
    } else {
      init();
    }
  } catch (e) {
    showError("The calculator could not start. Please call or WhatsApp " + cfg.phoneDisplay + " for a price.");
  }

  window.addEventListener("error", function () {
    showError("Something went wrong on this page. Please call or WhatsApp " + cfg.phoneDisplay + " and we'll quote you directly.");
  });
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
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
    "<url><loc>" + SITE_URL + "/</loc><changefreq>weekly</changefreq><priority>1.0</priority></url>" +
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

    if (request.method === "GET" && url.pathname === "/robots.txt") {
      return new Response(robotsTxt(), {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    if (request.method === "GET" && url.pathname === "/sitemap.xml") {
      return new Response(sitemapXml(), {
        headers: { "content-type": "application/xml; charset=utf-8" },
      });
    }

    if (request.method === "POST" && url.pathname === "/api/route") {
      return handleRoute(request, env);
    }

    if (request.method === "POST" && url.pathname === "/api/quote") {
      return handleQuote(request, env);
    }

    return new Response("Not Found", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  },
};

const MAX_PRODUCTS = 5;
const MAX_HTML_BYTES = 3_000_000;
const MAX_REDIRECTS = 4;
const ALLOWED_DOMAINS = [
  "amazon.fr", "fnac.com", "darty.com", "boulanger.com", "cdiscount.com",
  "ldlc.com", "materiel.net", "apple.com", "samsung.com", "sony.fr",
  "rakuten.com", "backmarket.fr", "topachat.com", " rueducommerce.fr"
].map(x => x.trim());

const RATE_WINDOW_MS = 10 * 60 * 1000;   // fenêtre de 10 minutes
const RATE_MAX_READS = 20;               // fiches lues (hors cache) par visiteur et par fenêtre
const PRODUCT_CACHE_SECONDS = 600;       // une fiche déjà lue est réutilisée 10 minutes
const MAX_BODY_BYTES = 20000;

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...extraHeaders }
  });
}

/* Seul le site lui-même peut appeler l'API (évite qu'un autre site consomme vos crédits Firecrawl). */
function isSameOrigin(request) {
  const origin = request.headers.get("Origin");
  if (!origin) return false;
  try { return new URL(origin).host === new URL(request.url).host; } catch { return false; }
}

function edgeCache() {
  try { return typeof caches !== "undefined" && caches.default ? caches.default : null; } catch { return null; }
}

/* Limite par adresse IP, via le cache Cloudflare. En cas de problème de cache, le site reste utilisable. */
async function consumeRate(request, cost) {
  const cache = edgeCache();
  if (!cache) return { ok: true };
  try {
    const ip = request.headers.get("CF-Connecting-IP") || "inconnue";
    const key = new Request("https://rate.comparex.internal/" + encodeURIComponent(ip));
    const now = Date.now();
    let used = 0, start = now;
    const hit = await cache.match(key);
    if (hit) { const d = await hit.json(); used = Number(d.used) || 0; start = Number(d.start) || now; }
    if (now - start >= RATE_WINDOW_MS) { used = 0; start = now; }
    if (used + cost > RATE_MAX_READS) return { ok: false, retryAfter: Math.max(1, Math.ceil((start + RATE_WINDOW_MS - now) / 1000)) };
    await cache.put(key, new Response(JSON.stringify({ used: used + cost, start }), {
      headers: { "Cache-Control": "max-age=" + Math.ceil(RATE_WINDOW_MS / 1000), "Content-Type": "application/json" }
    }));
    return { ok: true };
  } catch { return { ok: true }; }
}

function productCacheKey(url) {
  try { return new Request("https://product.comparex.internal/" + encodeURIComponent(validateTarget(url).toString())); } catch { return null; }
}
async function readCachedProduct(url) {
  const cache = edgeCache(), key = productCacheKey(url);
  if (!cache || !key) return null;
  try { const hit = await cache.match(key); return hit ? await hit.json() : null; } catch { return null; }
}
async function writeCachedProduct(url, product) {
  const cache = edgeCache(), key = productCacheKey(url);
  if (!cache || !key) return;
  try {
    await cache.put(key, new Response(JSON.stringify(product), {
      headers: { "Cache-Control": "max-age=" + PRODUCT_CACHE_SECONDS, "Content-Type": "application/json" }
    }));
  } catch { /* le cache est facultatif */ }
}

/* « Meilleure valeur » : uniquement quand le sens est sûr, et avec des unités normalisées (To→Go, kg→g, GHz→MHz). */
const LOWER_IS_BETTER = /\b(poids|épaisseur|prix|latence|consommation)\b/i;
const HIGHER_IS_BETTER = /(autonomie|capacité|mémoire|stockage|\bram\b|résolution|fréquence|rafraîchissement|puissance|pixels|\bmah\b|batterie|luminosité)/i;
function rankInfo(label, raw) {
  if (raw.length > 60) return null;
  const higherIsBetter = LOWER_IS_BETTER.test(label) ? false : HIGHER_IS_BETTER.test(label) ? true : null;
  if (higherIsBetter === null) return null;
  const m = raw.match(/-?\d+(?:[.,]\d+)?/);
  if (!m) return null;
  let numeric = Number(m[0].replace(",", "."));
  const unitMatch = raw.slice(m.index + m[0].length).match(/^\s*([a-zA-Z]+)/);
  const unit = unitMatch ? unitMatch[1].toLowerCase() : "";
  if (unit === "to" || unit === "tb" || unit === "kg" || unit === "ghz") numeric *= 1000;
  else if (unit === "mo" || unit === "mb") numeric /= 1000;
  return Number.isFinite(numeric) ? { numeric, higherIsBetter } : null;
}
function isAllowedHost(host) {
  const h = host.toLowerCase().replace(/^www\./, "");
  return ALLOWED_DOMAINS.some(domain => h === domain || h.endsWith("." + domain));
}
function validateTarget(value) {
  let u;
  try { u = new URL(value); } catch { throw new Error("Lien invalide."); }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) throw new Error("Seuls les liens http(s) publics sont acceptés.");
  if (u.port && !["80", "443"].includes(u.port)) throw new Error("Port non autorisé.");
  const host = u.hostname.toLowerCase();
  if (!isAllowedHost(host)) throw new Error("Boutique non encore prise en charge : " + host + ".");
  if (host === "localhost" || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":")) throw new Error("Adresse réseau non autorisée.");
  u.hash = "";
  return u;
}
function productFromFirecrawl(data, sourceUrl) {
  const html = data && (data.html || data.rawHtml) || "";
  if (html) {
    try { return extractProduct(html, sourceUrl); } catch (_) { /* On essaie les données produit structurées. */ }
  }

  const p = data && data.product;
  if (p && (p.title || p.name)) {
    const variant = Array.isArray(p.variants) ? p.variants[0] : null;
    const price = variant && variant.price;
    const amount = price && Number(price.amount);
    const specs = [];
    const values = variant && variant.values && typeof variant.values === "object" ? variant.values : {};
    for (const [label, value] of Object.entries(values)) {
      const raw = textValue(value);
      if (raw) specs.push({ key: "variant:" + label.toLowerCase(), label, category: "Caractéristiques", value: { raw } });
    }
    if (p.description) specs.push({ key: "description", label: "Description", category: "Informations générales", value: { raw: textValue(p.description).slice(0, 500) } });
    const name = textValue(p.title || p.name);
    return {
      sourceUrl,
      name: name.slice(0, 240),
      ...(p.brand ? { brand: textValue(p.brand) } : {}),
      ...(Number.isFinite(amount) && amount >= 0 ? { price: { amount, currency: /^[A-Z]{3}$/.test(String(price.currency || "EUR").toUpperCase()) ? String(price.currency || "EUR").toUpperCase() : "EUR" } } : {}),
      ...(variant && Array.isArray(variant.images) && variant.images[0] && variant.images[0].url ? { image: variant.images[0].url } : {}),
      category: textValue(p.category) || "autre",
      categoryLabel: textValue(p.category) || "Produit",
      specs
    };
  }

  const title = data && data.metadata && data.metadata.title;
  if (title) {
    const description = data.metadata.description || data.markdown || "";
    return {
      sourceUrl,
      name: textValue(title).slice(0, 240),
      category: "autre",
      categoryLabel: "Produit",
      specs: description ? [{ key: "description", label: "Description", category: "Informations générales", value: { raw: textValue(description).slice(0, 500) } }] : []
    };
  }
  throw new Error("Firecrawl n’a trouvé aucune donnée produit exploitable sur cette page.");
}


/* ===== Lecture des caractéristiques affichées dans le texte de la page (la plupart des boutiques ne les mettent pas dans les données structurées) ===== */
const SPEC_LABEL_WORDS = /(écran|ecran|dalle|diagonale|taille|résolution|resolution|définition|rafraîchissement|fréquence|luminosité|hdr|processeur|puce|chipset|cpu|gpu|carte graphique|cœurs?|coeurs?|mémoire|memoire|\bram\b|stockage|capacité|capacite|disque|\bssd\b|batterie|autonomie|recharge|charge|\bmah\b|appareil photo|caméra|camera|photo|vidéo|video|capteur|objectif|focale|zoom|stabilisation|système|systeme|\bos\b|android|\bios\b|windows|connectivité|connectivite|wi-?fi|bluetooth|\bnfc\b|\b5g\b|\b4g\b|\bsim\b|\busb\b|hdmi|thunderbolt|ethernet|jack|poids|dimensions?|épaisseur|largeur|hauteur|profondeur|couleur|matériau|materiau|étanchéité|etancheite|\bip\s?\d|puissance|audio|haut-parleurs?|microphone|réduction de bruit|codec|marque|modèle|modele|référence|reference|garantie constructeur|technologie|type d.écran|format|clavier|webcam|lecteur|ports?)/i;
const GENERIC_GROUPS = [
  [/écran|ecran|dalle|diagonale|taille|résolution|resolution|définition|rafraîchissement|fréquence|luminosité|hdr/i, "Écran"],
  [/processeur|puce|chipset|cpu|gpu|carte graphique|cœur|coeur/i, "Performances"],
  [/mémoire|memoire|\bram\b|stockage|capacité|capacite|disque|\bssd\b/i, "Mémoire et stockage"],
  [/appareil photo|caméra|camera|photo|vidéo|video|capteur|objectif|focale|zoom|stabilisation/i, "Photo et vidéo"],
  [/batterie|autonomie|recharge|charge|\bmah\b/i, "Batterie et recharge"],
  [/wi-?fi|bluetooth|\bnfc\b|\b5g\b|\b4g\b|\bsim\b|\busb\b|hdmi|thunderbolt|ethernet|jack|connectivité|connectivite|ports?/i, "Connectivité"],
  [/audio|haut-parleur|microphone|réduction de bruit|codec|puissance/i, "Audio"],
  [/poids|dimension|épaisseur|largeur|hauteur|profondeur|couleur|matériau|materiau|étanchéité|etancheite|\bip\s?\d/i, "Design et résistance"]
];
function genericGroup(label) {
  const rule = GENERIC_GROUPS.find(r => r[0].test(label));
  return rule ? rule[1] : "Autres informations";
}
/* Libellé de caractéristique propre : sans puce « - », court, et jamais une phrase. */
function cleanSpecLabel(l) {
  const t = String(l || "").replace(/^[\s\-–—•*·.:]+/, "").replace(/\s+/g, " ").trim();
  return t && t.length <= 48 && !/ [-–—] /.test(t) && t.split(" ").length <= 7 ? t : "";
}
function cleanMd(t) {
  return String(t || "").replace(/!\[[^\]]*\]\([^)]*\)/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`#>]+/g, "").replace(/\\([.\-_()])/g, "$1").replace(/\s+/g, " ").trim();
}
function specPairsFromMarkdown(markdown) {
  const pairs = [];
  for (const rawLine of String(markdown || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.length > 400) continue;
    let label = "", value = "";
    const row = line.match(/^\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|/);
    if (row && !/^[-:\s|]+$/.test(line)) { label = cleanMd(row[1]); value = cleanMd(row[2]); }
    else {
      const kv = cleanMd(line).match(/^([^:|]{2,48}?)\s*:\s+(.{1,200})$/);
      if (kv) { label = kv[1].trim(); value = kv[2].trim(); }
    }
    if (!label || !value || label.length > 48 || value.length > 200) continue;
    if (!SPEC_LABEL_WORDS.test(label)) continue;            // on ne garde que de vraies caractéristiques (pas « Livraison : gratuite »)
    if (/^(oui|non)?$/i.test(label) || /https?:\/\//i.test(value)) continue;
    pairs.push([label, value]);
  }
  return pairs;
}
function tokenSet(text) {
  return new Set(String(text || "").toLowerCase().replace(/,/g, ".").split(/[^a-z0-9àâäçéèêëîïôöùûüÿœ.]+/i).map(t => t.replace(/^\.+|\.+$/g, "")).filter(Boolean));
}
/* Garde-fou : une valeur proposée par l'IA n'est gardée que si chacun de ses mots/chiffres figure réellement dans la page. */
function appearsInPage(value, pageTokens) {
  const tokens = [...tokenSet(value)];
  return tokens.length > 0 && tokens.every(t => pageTokens.has(t));
}
function realSpecCount(product) {
  return (product.specs || []).filter(sp => sp.key !== "description" && sp.category !== "Informations générales").length;
}
function addPairs(product, pairs) {
  const known = new Set((product.specs || []).map(sp => sp.label.toLowerCase()));
  for (const [rawLabel, rawValue] of pairs) {
    const label = cleanSpecLabel(rawLabel);
    if (!label) continue;
    const value = String(rawValue).replace(/\s+/g, " ").trim().slice(0, 200);
    const l = label.toLowerCase();
    if (!value || known.has(l)) continue;
    known.add(l);
    const rank = rankInfo(label, value);
    product.specs.push({ key: "page:" + l.replace(/[^a-z0-9]+/g, "-"), label, category: genericGroup(label), value: { raw: value, ...(rank || {}) } });
  }
  return product;
}

async function firecrawlScrape(apiKey, body) {
  const response = await fetch("https://api.firecrawl.dev/v2/scrape", {
    method: "POST",
    headers: { "Authorization": "Bearer " + apiKey, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60000)
  });
  let payload;
  try { payload = await response.json(); } catch { throw new Error("Réponse illisible du service Firecrawl."); }
  return { response, payload };
}

const SPEC_SCHEMA = {
  type: "object",
  properties: { specs: { type: "array", items: { type: "object", properties: { label: { type: "string" }, value: { type: "string" } }, required: ["label", "value"] } } },
  required: ["specs"]
};
const SPEC_PROMPT = "Extrais uniquement les caractéristiques techniques réellement affichées sur cette fiche produit (écran, processeur, mémoire, stockage, batterie, appareil photo, connectivité, dimensions, poids, etc.). N'invente rien : si une information n'est pas écrite sur la page, ne l'inclus pas. Recopie les valeurs telles qu'elles sont écrites.";

/* Complète la fiche avec les caractéristiques lues dans le texte de la page, puis (si c'est encore maigre) avec l'extraction IA de Firecrawl, vérifiée contre la page. */
async function enrichProduct(product, data, targetUrl, apiKey) {
  const markdown = data && data.markdown || "";
  addPairs(product, specPairsFromMarkdown(markdown));
  if (realSpecCount(product) >= 6) return product;
  try {
    const { response, payload } = await firecrawlScrape(apiKey, {
      url: targetUrl, formats: [{ type: "json", prompt: SPEC_PROMPT, schema: SPEC_SCHEMA }],
      onlyMainContent: false, maxAge: 600000, proxy: "auto", location: { country: "FR", languages: ["fr-FR", "fr", "en"] }
    });
    const list = response.ok && payload && payload.success === true && payload.data && payload.data.json && payload.data.json.specs;
    if (Array.isArray(list)) {
      const pageTokens = tokenSet(markdown + " " + (data && data.html ? String(data.html).replace(/<[^>]+>/g, " ") : ""));
      const verified = list
        .filter(it => it && typeof it.label === "string" && typeof it.value === "string" && it.label.length <= 48 && appearsInPage(it.value, pageTokens))
        .map(it => [cleanMd(it.label), cleanMd(it.value)]);
      addPairs(product, verified);
    }
  } catch { /* l'extraction complémentaire est facultative : la fiche reste valable sans elle */ }
  return product;
}

async function fetchProductPage(inputUrl, env) {
  const target = validateTarget(inputUrl);
  const apiKey = env && env.FIRECRAWL_API_KEY;
  if (!apiKey) throw new Error("La clé Firecrawl manque dans les variables secrètes de Cloudflare.");

  const response = await fetch("https://api.firecrawl.dev/v2/scrape", {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + apiKey,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      url: target.toString(),
      formats: ["html", "markdown"],
      onlyMainContent: false,
      maxAge: 0,
      proxy: "auto",
      location: { country: "FR", languages: ["fr-FR", "fr", "en"] }
    }),
    signal: AbortSignal.timeout(60000)
  });

  let payload;
  try { payload = await response.json(); } catch { throw new Error("Réponse illisible du service Firecrawl."); }
  if (!response.ok || !payload || payload.success !== true || !payload.data) {
    const message = payload && (payload.error || payload.message);
    if (response.status === 401 || response.status === 403) throw new Error("La clé Firecrawl est refusée. Vérifiez la variable FIRECRAWL_API_KEY dans Cloudflare.");
    if (response.status === 402) throw new Error("Le quota ou les crédits Firecrawl sont insuffisants.");
    throw new Error(message ? "Firecrawl : " + String(message).slice(0, 220) : "Firecrawl n’a pas réussi à lire cette fiche (HTTP " + response.status + ").");
  }
  const product = productFromFirecrawl(payload.data, inputUrl);
  return enrichProduct(product, payload.data, target.toString(), apiKey);
}
function decodeEntities(s) {
  return String(s || "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}
function walk(value, out) {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) { value.forEach(v => walk(v, out)); return; }
  const type = value["@type"];
  if ((Array.isArray(type) ? type : [type]).some(t => String(t || "").toLowerCase() === "product")) out.push(value);
  Object.keys(value).forEach(k => walk(value[k], out));
}
function meta(html, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`<meta\\b(?=[^>]*(?:property|name)=["']${escaped}["'])[^>]*content=["']([^"']*)["'][^>]*>`, "i");
  const m = html.match(re);
  return m ? decodeEntities(m[1]) : "";
}
function textValue(v) {
  if (v == null) return "";
  if (typeof v === "string" || typeof v === "number") return String(v).trim();
  if (Array.isArray(v)) return v.map(textValue).filter(Boolean).join(", ");
  if (typeof v === "object") return textValue(v.name || v.value || v['@value']);
  return "";
}
function findOffer(product) {
  let offers = product.offers;
  if (Array.isArray(offers)) offers = offers[0];
  if (offers && offers.offers) offers = Array.isArray(offers.offers) ? offers.offers[0] : offers.offers;
  return offers || {};
}
function extractProduct(html, sourceUrl) {
  const blocks = [...html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  const found = [];
  for (const match of blocks) {
    try { walk(JSON.parse(decodeEntities(match[1].trim())), found); } catch { /* JSON-LD invalide : on essaie les autres sources. */ }
  }
  const p = found.find(x => x.name || x.model) || found[0] || {};
  const offer = findOffer(p);
  const name = textValue(p.name) || meta(html, "og:title") || meta(html, "twitter:title");
  if (!name) throw new Error("Aucun nom de produit détecté dans cette page.");
  const brand = textValue(p.brand) || textValue(p.manufacturer) || "";
  const currency = String(offer.priceCurrency || meta(html, "product:price:currency") || "EUR").toUpperCase();
  const rawPrice = offer.price ?? offer.lowPrice ?? meta(html, "product:price:amount");
  const amount = rawPrice === "" || rawPrice == null ? null : Number(String(rawPrice).replace(/\s/g, "").replace(",", "."));
  const categoryText = [textValue(p.category), textValue(p.name), textValue(p.description)].join(" ").toLowerCase();
  const categoryRules = [
    ["smartphone", /smartphone|téléphone|iphone|galaxy|pixel phone/],
    ["ordinateur", /ordinateur|pc portable|laptop|notebook|chromebook|macbook/],
    ["tablette", /tablette|ipad|tablet/],
    ["television", /téléviseur|television|tv oled|tv qled|smart tv/],
    ["audio", /casque|écouteur|earbud|headphone|airpod|enceinte|speaker/],
    ["montre", /montre connectée|smartwatch|watch series|fitness watch/],
    ["console", /console de jeux|playstation|xbox|nintendo switch/],
    ["photo", /appareil photo|camera|caméra|objectif photo/]
  ];
  const category = (categoryRules.find(rule => rule[1].test(categoryText)) || ["autre"])[0];
  const profiles = {
    smartphone: { title: "Smartphone", groups: [[/écran|display|dalle|pouce|inch|résolution|rafraîchissement/, "Écran"], [/processeur|chipset|cpu|gpu|puce|cœur|core/, "Performances"], [/ram|mémoire vive|stockage|capacité interne/, "Mémoire et stockage"], [/photo|caméra|camera|capteur|vidéo|optique|zoom/, "Photo et vidéo"], [/batterie|autonomie|mah|charge|recharge/, "Batterie et recharge"], [/5g|4g|wifi|bluetooth|nfc|sim|usb/, "Connectivité"], [/dimension|poids|étanchéité|protection|matériau|couleur/, "Design et résistance"]] },
    ordinateur: { title: "Ordinateur", groups: [[/processeur|cpu|core|ryzen|chipset/, "Processeur"], [/ram|mémoire vive/, "Mémoire vive"], [/stockage|ssd|disque|capacité/, "Stockage"], [/carte graphique|gpu|geforce|radeon|graphics/, "Graphismes"], [/écran|display|dalle|résolution|pouce|inch|hz/, "Écran"], [/batterie|autonomie|charge/, "Batterie"], [/poids|dimension|épaisseur|clavier|webcam/, "Format et équipement"], [/wifi|bluetooth|usb|hdmi|thunderbolt|ethernet/, "Connectique"]] },
    tablette: { title: "Tablette", groups: [[/écran|display|dalle|pouce|inch|résolution|hz/, "Écran"], [/processeur|puce|cpu|gpu/, "Performances"], [/ram|mémoire|stockage|capacité/, "Mémoire et stockage"], [/batterie|autonomie|mah|charge/, "Batterie"], [/stylet|clavier|accessoire/, "Accessoires"], [/wifi|5g|4g|bluetooth|usb/, "Connectivité"], [/poids|dimension|épaisseur/, "Format"]] },
    television: { title: "Téléviseur", groups: [[/écran|taille|pouce|inch|diagonale/, "Taille d’écran"], [/oled|qled|mini.?led|led|lcd|dalle|technologie/, "Technologie d’écran"], [/résolution|4k|8k|uhd|pixels/, "Résolution"], [/fréquence|hz|rafraîchissement|motion/, "Fluidité"], [/hdr|dolby vision|hdr10/, "HDR et image"], [/hdmi|usb|earc|optique|port/, "Connectique"], [/smart tv|système|os|assistant|wifi|bluetooth/, "Fonctions connectées"], [/puissance sonore|haut.?parleur|audio|dolby atmos/, "Audio"]] },
    audio: { title: "Audio", groups: [[/type|format|intra|circum|ouvert|fermé/, "Conception"], [/réduction de bruit|anc|isolation|transparence/, "Réduction de bruit"], [/autonomie|batterie|charge|mah/, "Autonomie et recharge"], [/bluetooth|codec|aptx|aac|ldac|multipoint|jack|usb/, "Connexion et codecs"], [/micro|microphone|appel/, "Microphones"], [/poids|résistance|ip[0-9]/, "Confort et résistance"]] },
    montre: { title: "Montre connectée", groups: [[/écran|display|dalle|pouce|inch/, "Écran"], [/capteur|santé|cardiaque|ecg|spo2|gps|sommeil/, "Capteurs et suivi"], [/autonomie|batterie|charge/, "Autonomie"], [/compatibilité|ios|android|système|os/, "Compatibilité"], [/étanchéité|atm|ip[0-9]|résistance/, "Résistance"], [/poids|dimension|bracelet/, "Format"]] },
    console: { title: "Console", groups: [[/processeur|cpu|gpu|graphique|teraflop/, "Performances"], [/stockage|ssd|capacité/, "Stockage"], [/résolution|4k|8k|fps|fréquence/, "Affichage"], [/lecteur|disque|blu.?ray|digital/, "Format"], [/wifi|bluetooth|usb|hdmi/, "Connectivité"]] },
    photo: { title: "Appareil photo", groups: [[/capteur|megapixel|mégapixel|mp|format/, "Capteur"], [/objectif|focale|ouverture|zoom/, "Objectif"], [/vidéo|video|4k|8k|fps/, "Vidéo"], [/autofocus|stabilisation|rafale/, "Mise au point et stabilisation"], [/écran|viseur/, "Visée"], [/poids|dimension|batterie|autonomie/, "Format et autonomie"]] },
    autre: { title: "Produit", groups: [] }
  };
  const profile = profiles[category];
  const specs = [];
  const addSpec = (key, label, value, group) => {
    label = cleanSpecLabel(label);
    const raw = textValue(value);
    if (!raw || !key || !label) return;
    const normalized = raw.replace(/\s+/g, " ").trim();
    if (specs.some(s => s.key === key)) return;
    const rank = rankInfo(label, normalized);
    specs.push({ key, label, category: group || "Autres informations", value: { raw: normalized, ...(rank || {}) } });
  };
  const groupFor = label => {
    const rule = profile.groups.find(item => item[0].test(String(label || "").toLowerCase()));
    return rule ? rule[1] : "Autres informations";
  };
  const properties = Array.isArray(p.additionalProperty) ? p.additionalProperty : (p.additionalProperty ? [p.additionalProperty] : []);
  for (const prop of properties) {
    const label = textValue(prop.name);
    if (label) addSpec("prop:" + label.toLowerCase().replace(/[^a-z0-9]+/g, "-"), label, prop.value, groupFor(label));
  }
  const commonFields = ["model", "sku", "gtin13", "color", "material", "weight"];
  const commonLabels = { gtin13: "EAN", model: "Modèle", sku: "Référence", color: "Couleur", material: "Matériau", weight: "Poids" };
  commonFields.forEach(key => { if (p[key]) addSpec("product:" + key, commonLabels[key], p[key], "Informations générales"); });
  const categoryFields = {
    smartphone: ["display", "screenSize", "screenResolution", "processor", "memory", "storage", "battery", "camera", "operatingSystem"],
    ordinateur: ["processor", "memory", "storage", "graphics", "display", "screenSize", "battery"],
    tablette: ["display", "screenSize", "processor", "memory", "storage", "battery"],
    television: ["display", "screenSize", "screenResolution", "resolution", "refreshRate", "audio"],
    audio: ["audio", "connectivity", "battery", "weight"],
    montre: ["display", "battery", "connectivity", "weight"],
    console: ["processor", "storage", "graphics", "connectivity"],
    photo: ["camera", "video", "display", "weight", "battery"]
  };
  const fieldLabels = { display: "Écran", screenSize: "Taille d’écran", screenResolution: "Résolution", processor: "Processeur", memory: "Mémoire vive", storage: "Stockage", battery: "Batterie", camera: "Appareil photo", operatingSystem: "Système", graphics: "Carte graphique", resolution: "Résolution", refreshRate: "Fréquence", audio: "Audio", connectivity: "Connectivité", video: "Vidéo", weight: "Poids" };
  (categoryFields[category] || []).forEach(key => {
    if (p[key]) addSpec("field:" + key, fieldLabels[key], p[key], groupFor(fieldLabels[key]));
  });
  const description = textValue(p.description) || meta(html, "description") || meta(html, "og:description");
  if (description) addSpec("description", "Description", description.slice(0, 500), "Informations générales");
  const image = Array.isArray(p.image) ? textValue(p.image[0]) : textValue(p.image);
  return {
    sourceUrl,
    name: name.slice(0, 240),
    ...(brand ? { brand } : {}),
    ...(Number.isFinite(amount) && amount >= 0 ? { price: { amount, currency: /^[A-Z]{3}$/.test(currency) ? currency : "EUR" } } : {}),
    ...(image ? { image } : {}),
    category,
    categoryLabel: profile.title,
    specs
  };
}
export async function onRequestPost({ request, env }) {
  if (!isSameOrigin(request)) return json({ error: "Origine non autorisée." }, 403);
  if (Number(request.headers.get("Content-Length") || 0) > MAX_BODY_BYTES) return json({ error: "Requête trop volumineuse." }, 413);
  let body;
  try { body = await request.json(); } catch { return json({ error: "Corps JSON invalide." }, 400); }
  if (!body || !Array.isArray(body.urls) || body.urls.length < 2 || body.urls.length > MAX_PRODUCTS) return json({ error: "Envoyez entre 2 et 5 liens produit." }, 400);
  const urls = body.urls.map(String);

  const cached = await Promise.all(urls.map(readCachedProduct));
  const toRead = cached.filter(c => !c).length;
  if (toRead > 0) {
    const limit = await consumeRate(request, toRead);
    if (!limit.ok) {
      const minutes = Math.ceil(limit.retryAfter / 60);
      return json({ error: "Trop de demandes. Réessayez dans " + minutes + " minute" + (minutes > 1 ? "s" : "") + "." }, 429, { "Retry-After": String(limit.retryAfter) });
    }
  }

  const results = await Promise.all(urls.map(async (url, i) => {
    if (cached[i]) return { ok: true, product: cached[i], cached: true };
    try {
      const product = await fetchProductPage(url, env);
      await writeCachedProduct(url, product);
      return { ok: true, product };
    } catch (error) {
      return { ok: false, error: { message: error && error.message ? error.message : "Lecture impossible." } };
    }
  }));
  return json({ results });
}

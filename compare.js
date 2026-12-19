const MAX_PRODUCTS = 5;
const MAX_HTML_BYTES = 3_000_000;
const MAX_REDIRECTS = 4;
const ALLOWED_DOMAINS = [
  "amazon.fr", "fnac.com", "darty.com", "boulanger.com", "cdiscount.com",
  "ldlc.com", "materiel.net", "apple.com", "samsung.com", "sony.fr",
  "rakuten.com", "backmarket.fr", "topachat.com", " rueducommerce.fr"
].map(x => x.trim());

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }
  });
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
async function fetchProductPage(inputUrl) {
  let target = validateTarget(inputUrl);
  let response;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    response = await fetch(target.toString(), {
      method: "GET",
      redirect: "manual",
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; COMPAREX/1.0; +https://comparex.pages.dev)",
        "Accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "fr-FR,fr;q=0.9,en;q=0.7"
      },
      signal: AbortSignal.timeout(12000)
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("Location");
      if (!location || hop === MAX_REDIRECTS) throw new Error("Trop de redirections ou redirection invalide.");
      target = validateTarget(new URL(location, target).toString());
      continue;
    }
    break;
  }
  if (!response || !response.ok) throw new Error("La boutique a refusé la lecture (HTTP " + (response ? response.status : "inconnu") + ").");
  const type = response.headers.get("Content-Type") || "";
  if (!/text\/html|application\/xhtml\+xml/i.test(type)) throw new Error("La page reçue n’est pas une page produit HTML.");
  const declared = Number(response.headers.get("Content-Length") || 0);
  if (declared > MAX_HTML_BYTES) throw new Error("La page est trop volumineuse.");
  const html = await response.text();
  if (html.length > MAX_HTML_BYTES) throw new Error("La page est trop volumineuse.");
  return extractProduct(html, inputUrl);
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
    const raw = textValue(value);
    if (!raw || !key) return;
    const normalized = raw.replace(/\s+/g, " ").trim();
    if (specs.some(s => s.key === key)) return;
    const numericMatch = normalized.match(/-?\d+(?:[.,]\d+)?/);
    const numeric = numericMatch ? Number(numericMatch[0].replace(",", ".")) : null;
    const higherIsBetter = /autonomie|capacité|mémoire|stockage|ram|résolution|fréquence|puissance|pixels|mp|mah|gb|go|tb|to|watt|w/i.test(label);
    specs.push({ key, label, category: group || "Autres informations", value: { raw: normalized, ...(numeric !== null && Number.isFinite(numeric) ? { numeric, higherIsBetter } : {}) } });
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
export async function onRequestPost({ request }) {
  let body;
  try { body = await request.json(); } catch { return json({ error: "Corps JSON invalide." }, 400); }
  if (!body || !Array.isArray(body.urls) || body.urls.length < 2 || body.urls.length > MAX_PRODUCTS) return json({ error: "Envoyez entre 2 et 5 liens produit." }, 400);
  const results = await Promise.all(body.urls.map(async url => {
    try {
      const product = await fetchProductPage(String(url));
      return { ok: true, product };
    } catch (error) {
      return { ok: false, error: { message: error && error.message ? error.message : "Lecture impossible." } };
    }
  }));
  return json({ results });
}

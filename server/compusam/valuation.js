// What a listing IS (product, model, variant, condition) and what it's WORTH.
// Pure functions — no database, no network — so they can be tested directly.
//
// The app's Hunter Score (src/lib/scoring.ts) ranks listings within one search;
// this module answers a different question for the agents: "if we bought this,
// what would a working one resell for?". The iPhone/MacBook parsing follows the
// same rules as scoring.ts so both sides group listings the same way.

const W = 'a-z0-9áéíóúüñ';
const word = (s) => new RegExp(`(?:^|[^${W}])(?:${s})(?=$|[^${W}])`, 'i');

export function productTypeOf(text) {
  const t = (text || '').toLowerCase();
  if (/iphone/.test(t)) return 'iphone';
  if (/macbook/.test(t)) return 'macbook';
  if (/ipad/.test(t)) return 'ipad';
  if (/airpods/.test(t)) return 'airpods';
  if (/steam\s*deck/.test(t)) return 'steamdeck';
  if (/switch/.test(t) && /nintendo|oled|lite/.test(t)) return 'switch';
  if (word('ps5|play\\s*station\\s*5').test(t)) return 'ps5';
  if (/thinkpad/.test(t)) return 'thinkpad';
  return 'generic';
}

function storageOf(t) {
  const tb = t.match(/(?:^|\D)([12])\s*tb(?![a-z])/i);
  if (tb) return `${tb[1]}TB`;
  const gb = t.match(/(?:^|\D)(16|32|64|128|256|512)\s*gb(?![a-z])/i);
  return gb ? `${gb[1]}GB` : null;
}

// The title must name the product itself. Without this, a "Volante Logitech" or a
// "PS3 y PS4" bundle found by the "ps5" search was valued as a PS5.
const MENTIONS = {
  iphone: /iphone/, macbook: /macbook/, ipad: /ipad/, airpods: /airpods/,
  switch: /switch/, ps5: /ps5|play\s*station\s*5/, steamdeck: /steam\s*deck/, thinkpad: /thinkpad/,
};

// ─── Is it the device itself, or something FOR it? ───────────
// Device listings name the device first ("PS5 Slim 1TB") or after a few harmless
// words ("Consola", "Sony", "Vendo", "Nueva"). Anything else in front means the
// device is only what the item is for: "PlayStation Portal ps5" (a €200 remote
// player, valued as a €665 console), "Logitech G29 PS5", "GTA 6 ps5",
// "Pantalla iPhone 13", "Apple Pencil 2 iPad".
const ACCENTS = new RegExp('[\\u0300-\\u036f]', 'g'); // combining marks left by NFD
const fold = (s) => String(s || '').toLowerCase().normalize('NFD').replace(ACCENTS, '').replace(/\s+/g, ' ');
const LEAD_WORDS = new Set((
  'consola videoconsola sony nintendo apple valve lenovo movil telefono smartphone portatil ordenador laptop tablet ' +
  'vendo vende venta se mi la el una un de en nuevo nueva nuevos nuevas precintado precintada a estrenar new sealed ' +
  'oferta ofertas chollo ganga liquidacion urge urgente vender como perfecto perfecta impecable buen buena estado ' +
  'original reacondicionado reacondicionada seminuevo seminueva edicion pack completo completa regalo ' +
  'garantia disponible solo hoy oportunidad ocasion unico unica entrega persona sin abrir uso sellado sellada impoluto impoluta ultrabook ' +
  // a broken device listed damage-first ("Pantalla rota iPhone 12", "Para piezas MacBook")
  'roto rota rotos rotas averiado averiada estropeado estropeada para piezas no enciende funciona'
).split(' '));
// Look-alikes named right AFTER the device ("PS5 Portal", "iPad Pro Magic Keyboard").
// Not when it's clearly a bundle ("PS5 + DualSense") or the device is described first ("PS5 825GB mando").
const AFTER = {
  ps5: /portal|portable|remote\s*player|vr\s*2|psvr|dualsense|pulse|volante|mando|cascos|auriculares|juegos?|videojuegos?|camara/,
  ipad: /magic\s*keyboard|smart\s*keyboard|keyboard|teclado|pencil|folio|funda|carcasa/,
  switch: /pro\s*controller|mando|joy-?cons?|amiibo|juegos?|videojuegos?|dock|funda|estuche|cartucho/,
  steamdeck: /dock|funda|estuche/,
};
const BUNDLE = /[+&,]|\b(con|y|sin|pack|bundle|incluye|incluido|mas|regalo|with|and)\b/;
const DESCRIBED = {
  ps5: /\d+\s*(gb|tb)|consola|\bfat\b|slim|digital|\bpro\b|edicion|estandar|standard|lector|disco|chasis/,
  ipad: /\d+\s*gb|wi-?fi|cellular|lte|[45]g\b|generacion|\bgen\b/,
  switch: /oled|lite|v2|consola|\d+\s*gb/,
  steamdeck: /\d+\s*(gb|tb)|oled|lcd/,
};
export function notTheDevice(title, type) {
  const at = MENTIONS[type];
  if (!at) return false;
  const t = fold(title);
  const m = at.exec(t);
  if (!m) return false;
  const lead = t.slice(0, m.index)
    .replace(/\b(pantalla|cristal|tapa|trasera)\s+(rot[oa]|rajad[oa]|partid[oa])\b/g, 'rota')
    .replace(/\b\d+\s*(gb|tb)\b|\b(19|20)\d\d\b/g, ' ')                                // "256GB iPhone 13", "2020 MacBook Pro"
    .replace(/\+\s*\d*\s*(juegos?|videojuegos?|mandos?|accesorios|extras|fundas?)\b/g, ' '); // "+15 juegos! Nintendo Switch"
  if (/\p{L}/u.test(lead.replace(/[a-z]/g, ''))) return true;                         // "金属丝 ps5": words in another script
  if (lead.split(/[^a-z0-9]+/).filter(Boolean).some(w => !LEAD_WORDS.has(w))) return true;
  const rest = t.slice(m.index + m[0].length);
  const o = AFTER[type]?.exec(rest);
  if (!o) return false;
  const between = rest.slice(0, o.index);
  return !BUNDLE.test(between) && !DESCRIBED[type].test(between);
}

// model: the coarse group ("iphone 13"); variant: the fine one ("iphone 13 128GB").
// Either is null when the title doesn't say, or the listing isn't the device itself.
export function modelAndVariant(title, type = productTypeOf(title)) {
  const t = (title || '').toLowerCase().replace(/\s+/g, ' ');
  let model = null, variant = null;
  if (MENTIONS[type] && !MENTIONS[type].test(t)) return { model, variant };
  if (notTheDevice(title, type)) return { model, variant };

  switch (type) {
    case 'iphone': {
      const m = t.match(/iphone\s*(\d{1,2}\s*pro\s*max|\d{1,2}\s*pro|\d{1,2}\s*plus|\d{1,2}\s*mini|\d{1,2}e?|se|xs\s*max|xs|xr|x)(?![a-z0-9])/i);
      if (m) {
        model = 'iphone ' + m[1].replace(/\s+/g, ' ').trim();
        const s = storageOf(t);
        variant = s ? `${model} ${s}` : null;
      }
      break;
    }
    case 'macbook': {
      const kind = /\bair\b/.test(t) ? 'macbook air' : /\bpro\b/.test(t) ? 'macbook pro' : 'macbook';
      const chipM = t.match(/\bm([1-4])(\s*(pro|max))?\b/);
      const yearM = t.match(/\b(20[0-2]\d)\b/);
      const chip = chipM ? `m${chipM[1]}${chipM[3] ? ' ' + chipM[3] : ''}` : yearM ? yearM[1] : null;
      const sizeM = t.match(/\b(1[1-7])(?:[.,]\d)?\s*(?:"|''|”|pulgadas|pulg|inch|in\b)/);
      model = chip ? `${kind} ${chip}` : kind;
      variant = chip && sizeM ? `${model} ${sizeM[1]}in` : null;
      break;
    }
    case 'ipad': {
      const m = t.match(/ipad\s*(pro\s*(?:11|12[.,]9|13)|air\s*\d?|mini\s*\d?|\d{1,2}(?:ª|a|th)?(?:\s*gen)?)/);
      if (m) {
        model = 'ipad ' + m[1].replace(/(ª|a|th)?\s*gen$/, '').replace(/ª|th$/, '').trim();
        const s = storageOf(t);
        variant = s ? `${model} ${s}` : null;
      } else model = 'ipad';
      break;
    }
    case 'airpods': {
      model = /pro\s*2|pro\s*\(?2/.test(t) ? 'airpods pro 2' : /pro/.test(t) ? 'airpods pro' : /max/.test(t) ? 'airpods max'
        : /airpods\s*(3|4)/.test(t) ? `airpods ${t.match(/airpods\s*(3|4)/)[1]}` : 'airpods';
      variant = model;
      break;
    }
    case 'switch': {
      model = /oled/.test(t) ? 'switch oled' : /lite/.test(t) ? 'switch lite' : 'switch';
      variant = model;
      break;
    }
    case 'ps5': {
      model = /digital/.test(t) ? 'ps5 digital' : /slim/.test(t) ? 'ps5 slim' : /\bpro\b/.test(t) ? 'ps5 pro' : 'ps5';
      variant = model;
      break;
    }
    case 'steamdeck': {
      model = /oled/.test(t) ? 'steam deck oled' : 'steam deck';
      const s = storageOf(t);
      variant = s ? `${model} ${s}` : null;
      break;
    }
    case 'thinkpad': {
      const m = t.match(/\b([txlep]\d{2,3}s?|x1\s*carbon(?:\s*gen\s*\d+)?|x1\s*yoga)\b/);
      model = m ? `thinkpad ${m[1].replace(/\s+/g, ' ')}` : 'thinkpad';
      variant = model;
      break;
    }
    default:
      break;
  }
  return { model, variant };
}

// Sold as broken / for parts. Title only: descriptions often say "nada roto".
const BROKEN_RE = word('para piezas|de piezas|despiece|no enciende|no funciona|no carga|averiad[oa]s?|rot[oa]s?|defectuos[oa]s?|broken|for parts|faulty|pantalla rota|cristal roto');
export function isBroken(title) {
  return BROKEN_RE.test(title || '');
}

// Listings the team must never buy, whatever the price.
const RED_FLAGS = [
  [word('icloud|bloquead[oa]|cuenta google|frp|mdm|reportad[oa]|blacklist|lista negra'), 'locked or reported'],
  [word('banead[oa]|baneo|ban\\s+psn|sin\\s+online'), 'banned from online play (resells far lower)'],
  [word('r[eé]plica|imitaci[oó]n|falso|clon|no es original|copia'), 'not genuine'],
  [word('solo caja|caja vac[ií]a|sin placa|carcasa vac[ií]a'), 'box or shell only'],
  [word('busco|compro|cambio por|se cambia'), 'wanted ad or swap'],
];
export function redFlag(title, description = '') {
  const text = `${title || ''} ${description || ''}`;
  for (const [re, reason] of RED_FLAGS) if (re.test(text)) return reason;
  return null;
}

export function median(values) {
  const s = values.filter(v => Number.isFinite(v)).sort((a, b) => a - b);
  if (s.length === 0) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export const round5 = (n) => Math.round(n / 5) * 5;
export const floor5 = (n) => Math.floor(n / 5) * 5;

// ─── Damage in the description ───────────────────────────────
// Sellers often title a broken phone just "iphone 15 pro" and put "pantalla rota"
// in the description. Reading only the title filed those as working units — as
// candidates AND as price comparables (which dragged market prices down).
const NEGATED = /(sin|nada|ning[uú]n|ninguna|ni|no tiene|no hay|cero|libre de)\s+(\S+\s+){0,2}$/i;
const DAMAGE = [
  ['screen', /pantalla\s+(\S+\s+){0,2}(rot[oa]|rajad[oa]|partid[oa]|agrietad[oa]|quebrad[oa]|astillad[oa])|(cristal|t[aá]ctil|display)\s+(rot[oa]|rajad[oa]|partid[oa])|(rot[oa]|rajad[oa])\s+(la\s+)?pantalla|golpe\s+en\s+(la\s+)?pantalla|pantalla\s+con\s+(un\s+|una\s+)?(golpe|raja|grieta|fisura|l[ií]nea)|pantalla\s+(\S+\s+){0,2}(no\s+funciona|no\s+va|en\s+negro|con\s+manchas)/i],
  ['back', /(parte\s+de\s+atr[aá]s|parte\s+trasera|trasera|tapa\s+trasera|cristal\s+trasero|carcasa)\s+(\S+\s+){0,2}(rot[oa]|rajad[oa]|partid[oa]|golpead[oa])|golpe\s+(por\s+)?(detr[aá]s|atr[aá]s|en\s+la\s+trasera)|cambio\s+de\s+(carcasa|tapa|trasera)/i],
  ['not working', /\b(no\s+funciona|no\s+enciende|no\s+arranca|no\s+carga|no\s+da\s+imagen|averiad[oa]|para\s+piezas|face\s*id\s+no|sin\s+face\s*id|c[aá]mara\s+(\S+\s+)?no\s+funciona|altavoz\s+no|micro\s+no\s+funciona|wifi\s+no|bluetooth\s+no)/i],
];
export function damageIn(text) {
  const t = String(text || '').replace(/\s+/g, ' ');
  const defects = [];
  for (const [what, re] of DAMAGE) {
    const m = re.exec(t);
    if (!m) continue;
    if (NEGATED.test(t.slice(Math.max(0, m.index - 30), m.index))) continue;
    defects.push(what);
  }
  // Battery health under 80% is a defect too (a battery job before resale)
  const bat = t.match(/(?:bater[ií]a|salud|health)\D{0,20}?(\d{2,3})\s*%|(\d{2,3})\s*%\s*(?:de\s+)?(?:bater[ií]a|salud)|(\d{2,3})\s+de\s+salud/i);
  const battery = bat ? Number(bat[1] || bat[2] || bat[3]) : null;
  return { broken: defects.length > 0, defects, battery: battery && battery <= 100 ? battery : null };
}

// What a WORKING unit sells for, from comparable listings.
// comps: [{ price, isReserved }] — working units of the same variant (or model).
// Uses the asking-price median (a little under it, to sell within a week).
// Reserved listings are NOT used as the price: the ones that get reserved fastest
// are the cheapest, which made every market price too low. They only count as
// demand (reservedCount).
export function marketValue(comps, minComparables = 5) {
  // One vote per seller per price: a shop listing the same phone ten times
  // shouldn't outvote ten private sellers.
  const seen = new Set();
  const priced = comps.filter(c => {
    if (!(c.price > 0)) return false;
    const key = c.sellerId ? `${c.sellerId}|${c.price}` : null;
    if (key && seen.has(key)) return false;
    if (key) seen.add(key);
    return true;
  });
  if (priced.length < minComparables) return null;
  const rawMedian = median(priced.map(c => c.price));
  // Drop the junk tails (scam-cheap, fantasy-expensive) before the real median
  const kept = priced.filter(c => c.price >= rawMedian * 0.5 && c.price <= rawMedian * 1.8);
  const askingMedian = median(kept.map(c => c.price));
  const reserved = kept.filter(c => c.isReserved);
  const market = askingMedian * 0.95;
  const prices = kept.map(c => c.price).sort((a, b) => a - b);
  const q1 = prices[Math.floor(prices.length / 4)], q3 = prices[Math.floor(prices.length * 3 / 4)];
  const spread = askingMedian ? (q3 - q1) / askingMedian : 1;
  const confidence = kept.length >= 12 && spread < 0.3 ? 'high' : kept.length >= minComparables && spread < 0.5 ? 'medium' : 'low';
  // Demand from turnover: for a model that sells fast, most live listings are
  // recent (the older ones already sold); slow models pile up old listings.
  // (Reserved listings can't be used for this — Wallapop search never returns them.)
  const dated = kept.filter(c => c.listedAt);
  const weekAgo = Date.now() - 7 * 86400000;
  const demand = dated.length >= minComparables ? dated.filter(c => new Date(c.listedAt).getTime() > weekAgo).length / dated.length : null;
  const liquidity = demand == null ? 'normal' : demand >= 0.6 ? 'fast' : demand >= 0.3 ? 'normal' : 'slow';
  return {
    market: Math.round(market),
    // List a little under the market so it sells within about a week. Speed
    // affects the ranking (dealScore), not the price.
    resale: round5(market * 0.97),
    comparables: kept.length,
    reservedCount: reserved.length,
    spread: Math.round(spread * 100) / 100,
    confidence,
    demand: demand == null ? null : Math.round(demand * 100) / 100,
    liquidity,
    daysToSell: liquidity === 'fast' ? 4 : liquidity === 'normal' ? 9 : 18,
  };
}

// ─── What the description says about the seller ─────────────
// "negociable" / "urge" → there's room to open lower; "precio fijo" → there isn't.
export function negotiationCue(description) {
  const t = String(description || '').toLowerCase();
  if (/(precio\s+fijo|no\s+(se\s+)?negoci|no\s+acepto\s+ofertas|no\s+rebajo|precio\s+no\s+negociable|abstenerse\s+(regateos|ofertas))/.test(t)) return 'firm';
  if (/(urge|urgente|me\s+mudo|mudanza|necesito\s+vender|hoy\s+mismo|liquido|liquidaci[oó]n)/.test(t)) return 'urgent';
  if (/(negociable|acepto\s+ofertas|escucho\s+ofertas|abierto\s+a\s+ofertas|hablamos\s+el\s+precio)/.test(t)) return 'flexible';
  return null;
}

// How far under asking to open, by cue
export const OPENING_DISCOUNT = { firm: 0.03, flexible: 0.15, urgent: 0.15, default: 0.10 };

// Condition from Wallapop's own rating → resale multiplier for a working unit
export const CONDITION_FACTOR = { new: 1.03, as_good_as_new: 1.0, good: 0.97, fair: 0.88 };

// One number to rank deals by: profit, adjusted for how fast it sells and how
// much money it ties up. €80 on a phone that sells in 4 days beats €90 on a
// laptop that sits for three weeks.
export function dealScore({ expectedNet, buyPrice, daysToSell = 9, confidence = 'medium' }) {
  const speed = 9 / Math.max(3, daysToSell);              // 1.0 at 9 days, >1 faster
  const roi = buyPrice > 0 ? expectedNet / buyPrice : 0;   // profit per € tied up
  const trust = confidence === 'high' ? 1.1 : confidence === 'low' ? 0.7 : 1;
  return Math.round(expectedNet * Math.sqrt(speed) * (0.8 + Math.min(roi, 1)) * trust);
}

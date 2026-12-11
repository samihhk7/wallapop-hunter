// Fixer's catalog: which faults are an easy fix, roughly what the part costs, how
// long it takes. ROUGH DEFAULT PRICES for aftermarket parts in Spain — check them
// against your own supplier and edit here; Ledger will show where they're off.
//
// Deliberately NOT in the catalog (always rejected): anything board-level or
// unknown — "no enciende", liquid damage, locked devices. Those are gambles, not
// repairs.

const W = 'a-z0-9áéíóúüñ';
const word = (s) => new RegExp(`(?:^|[^${W}])(?:${s})(?=$|[^${W}])`, 'i');

const HARD = word('no enciende|no arranca|placa|logic ?board|mojad[oa]|agua|l[ií]quido|humedad|icloud|bloquead[oa]|mdm|gpu|chip|cortocircuito|no da imagen|bucle|reinicia|face ?id no|sin face ?id');
// Back glass / housing: on iPhones a slow, fiddly job — not an "easy fix" (this is
// what sank the €300 iPhone 15 Pro: broken screen AND broken back)
const BACK = /(parte\s+de\s+atr[aá]s|parte\s+trasera|trasera|tapa\s+trasera|cristal\s+trasero|carcasa)\s+(\S+\s+){0,2}(rot[oa]|rajad[oa]|partid[oa]|golpead[oa])|golpe\s+(por\s+)?(detr[aá]s|atr[aá]s)|cambio\s+de\s+(carcasa|tapa|trasera)/i;

// partCost by model where it matters (screens), else a flat price.
const IPHONE_SCREEN = [
  [/iphone 1[45] pro/, 150], [/iphone 1[45]/, 95], [/iphone 13 pro/, 120], [/iphone 13/, 75],
  [/iphone 12/, 60], [/iphone 11 pro/, 55], [/iphone 11/, 35], [/iphone (x|xs|xr)/, 35], [/iphone/, 30],
];
const MACBOOK_SCREEN = [
  [/macbook (air|pro) m[2-4]/, 190], [/macbook pro m1 (pro|max)/, 260], [/macbook (air|pro) m1/, 135], [/macbook/, 120],
];
const byModel = (table, model) => (table.find(([re]) => re.test(model || '')) || [null, null])[1];

export const CATALOG = [
  { family: 'iphone',   defect: 'screen',  re: word('pantalla|cristal|display|t[aá]ctil'), cost: m => byModel(IPHONE_SCREEN, m), minutes: 40, difficulty: 2 },
  { family: 'iphone',   defect: 'battery', re: word('bater[ií]a|salud de bater[ií]a|condici[oó]n de bater[ií]a'), cost: () => 25, minutes: 30, difficulty: 2 },
  { family: 'iphone',   defect: 'charging port', re: word('no carga|conector|puerto de carga|lightning'), cost: () => 15, minutes: 45, difficulty: 3 },
  { family: 'macbook',  defect: 'screen',  re: word('pantalla|display|cristal'), cost: m => byModel(MACBOOK_SCREEN, m), minutes: 60, difficulty: 3 },
  { family: 'macbook',  defect: 'battery', re: word('bater[ií]a|service battery|mantenimiento'), cost: () => 55, minutes: 60, difficulty: 3 },
  { family: 'thinkpad', defect: 'battery', re: word('bater[ií]a'), cost: () => 30, minutes: 10, difficulty: 1 },
  { family: 'thinkpad', defect: 'keyboard', re: word('teclado|teclas'), cost: () => 25, minutes: 30, difficulty: 2 },
  { family: 'thinkpad', defect: 'screen',  re: word('pantalla|display'), cost: () => 45, minutes: 30, difficulty: 2 },
  { family: 'thinkpad', defect: 'storage', re: word('sin disco|sin ssd|sin hdd|sin almacenamiento'), cost: () => 25, minutes: 10, difficulty: 1 },
];

// → { ok: true, defect, part_cost, minutes, difficulty } | { ok: false, reason }
export function diagnose({ title, description, productType, model }) {
  const text = `${title || ''}\n${description || ''}`;
  if (HARD.test(text)) return { ok: false, reason: 'not an easy fix (board, liquid, lock or won’t power on)' };
  if (productType === 'iphone' && BACK.test(text)) return { ok: false, reason: 'back glass or housing damaged — not an easy fix' };
  const options = CATALOG.filter(c => c.family === productType);
  if (options.length === 0) return { ok: false, reason: `no repair playbook for ${productType}` };
  // Title first (that's where sellers name the fault), then description
  const hit = options.find(c => c.re.test(title || '')) || options.find(c => c.re.test(description || ''));
  if (!hit) return { ok: false, reason: 'fault not clear from the listing' };
  const part_cost = hit.cost(model);
  if (!part_cost) return { ok: false, reason: `no part price for ${model || productType} ${hit.defect}` };
  return { ok: true, defect: hit.defect, part_cost, minutes: hit.minutes, difficulty: hit.difficulty };
}

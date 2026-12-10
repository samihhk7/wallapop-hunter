// Dispatch's maths: distances, drive-or-ship, and an ordered pickup run.
// Pure functions. Distances are straight-line × a road factor — good enough to
// group pickups and estimate a run, not turn-by-turn navigation.

const ROAD_FACTOR = 1.3;       // straight line → typical road distance in a city region
const AVG_KMH = 28;            // Madrid driving incl. traffic
const MINUTES_PER_STOP = 12;   // park, meet, test, pay

export function haversineKm(a, b) {
  if (!a || !b || a.lat == null || b.lat == null) return null;
  const R = 6371, rad = (d) => d * Math.PI / 180;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export const roadKm = (a, b) => {
  const d = haversineKm(a, b);
  return d == null ? null : d * ROAD_FACTOR;
};

// 'pickup' | 'ship' | 'unreachable' for one listing
export function logisticsFor(listing, company) {
  const home = { lat: company.home_lat, lng: company.home_lng };
  const km = roadKm(home, { lat: listing.lat, lng: listing.lng });
  if (km != null && km <= company.max_pickup_km) return { mode: 'pickup', km: Math.round(km) };
  if (listing.allows_shipping) return { mode: 'ship', km: km == null ? null : Math.round(km) };
  return { mode: 'unreachable', km: km == null ? null : Math.round(km) };
}

// Next pickup slot: Saturday 10:30 (Madrid), or tomorrow evening if Saturday is
// more than 4 days away. Returns a Date in UTC.
export function nextPickupSlot(now = new Date()) {
  const madrid = new Date(now.toLocaleString('en-US', { timeZone: 'Europe/Madrid' }));
  const offset = madrid.getTime() - now.getTime(); // Madrid wall clock vs UTC
  const day = madrid.getDay(); // 0 Sun … 6 Sat
  const daysToSat = (6 - day + 7) % 7 || (madrid.getHours() < 9 ? 0 : 7);
  const slot = new Date(madrid);
  if (daysToSat <= 4) {
    slot.setDate(madrid.getDate() + daysToSat);
    slot.setHours(10, 30, 0, 0);
  } else {
    slot.setDate(madrid.getDate() + 1);
    slot.setHours(18, 30, 0, 0);
  }
  return new Date(slot.getTime() - offset);
}

// Orders stops nearest-first from home and times them.
// stops: [{ id, lat, lng, label }] → { order: [{...stop, km, eta}], totalKm, minutes }
export function planRun(home, stops, start = nextPickupSlot()) {
  const left = stops.filter(s => s.lat != null && s.lng != null);
  const order = [];
  let here = home, totalKm = 0, minutes = 0;
  while (left.length) {
    left.sort((a, b) => roadKm(here, a) - roadKm(here, b));
    const next = left.shift();
    const km = roadKm(here, next);
    totalKm += km;
    minutes += (km / AVG_KMH) * 60;
    order.push({ ...next, km: Math.round(km * 10) / 10, eta: new Date(start.getTime() + minutes * 60000) });
    minutes += MINUTES_PER_STOP;
    here = next;
  }
  const back = order.length ? roadKm(here, home) : 0;
  totalKm += back;
  minutes += (back / AVG_KMH) * 60;
  return { order, totalKm: Math.round(totalKm), minutes: Math.round(minutes), start };
}

// "sábado 13 dic, 10:30" in Madrid time
export function formatSlot(date) {
  return new Intl.DateTimeFormat('es-ES', {
    timeZone: 'Europe/Madrid', weekday: 'long', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
  }).format(date);
}

export function parseEuropeanDate(dateStr: string | undefined | null): Date | null {
  if (!dateStr) return null;
  try {
    const match = dateStr.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/);
    if (match) {
      const day = parseInt(match[1]);
      const month = parseInt(match[2]);
      const year = parseInt(match[3]);
      if (day >= 1 && day <= 31 && month >= 1 && month <= 12) {
        const d = new Date(year, month - 1, day);
        if (d.getDate() === day && d.getMonth() === month - 1 && d.getFullYear() === year) {
          return d;
        }
      }
    }
    const fallback = new Date(dateStr);
    if (!isNaN(fallback.getTime()) && fallback.getFullYear() > 1900) return fallback;
    return null;
  } catch {
    return null;
  }
}

export function formatDisplayDate(dateStr: string | undefined | null): string {
  if (!dateStr) return '';
  try {
    const match = dateStr.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/);
    if (match) {
      const day = parseInt(match[1]);
      const month = parseInt(match[2]);
      const year = match[3];
      if (day >= 1 && day <= 31 && month >= 1 && month <= 12) {
        return `${day.toString().padStart(2, '0')}/${month.toString().padStart(2, '0')}/${year}`;
      }
    }
    const d = new Date(dateStr);
    if (!isNaN(d.getTime())) {
      return `${d.getDate().toString().padStart(2, '0')}/${(d.getMonth() + 1).toString().padStart(2, '0')}/${d.getFullYear()}`;
    }
    return dateStr;
  } catch {
    return dateStr;
  }
}

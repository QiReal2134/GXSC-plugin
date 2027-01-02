const DAY = 86_400_000;
const OFFSET = 8 * 3_600_000;

// 正月初一、端午、中秋。不同版本的 ICU 在朔日临近午夜时可能差一天。
// 以香港天文台公农历对照表为准 https://www.hko.gov.hk/tc/gts/time/conversion.htm
const dates: Record<number, [number, number, number]> = {
  2025: [129, 531, 1006], 2026: [217, 619, 925], 2027: [206, 609, 915],
  2028: [126, 528, 1003], 2029: [213, 616, 922], 2030: [203, 605, 912],
  2031: [123, 624, 1001], 2032: [211, 612, 919], 2033: [131, 601, 908],
  2034: [219, 620, 927],
};

export const festivals = {
  newyear: { title: '岁启新章', label: '新年', dates: '12月31日至1月3日' },
  spring: { title: '灯火迎春', label: '春节', dates: '除夕至正月初六' },
  dragon: { title: '粽叶清风', label: '端午', dates: '农历五月初五' },
  moon: { title: '桂影望舒', label: '中秋', dates: '农历八月十五' },
  national: { title: '山河锦绣', label: '国庆', dates: '10月1日至7日' },
  winter: { title: '松枝初雪', label: '圣诞', dates: '12月24日至26日' },
};
export type Festival = keyof typeof festivals;
export type SkinChoice = Festival | 'auto' | 'off';

export function parseChoice(value: string | null): SkinChoice {
  return value && (value === 'off' || Object.hasOwn(festivals, value)) ? value as SkinChoice : 'auto';
}

function lunarFestival(date: Date, md: number): Festival | null {
  const year = date.getUTCFullYear();
  const known = dates[year];
  if (known) {
    const [spring, dragon, moon] = known;
    const start = Date.UTC(year, Math.floor(spring / 100) - 1, spring % 100);
    const distance = (date.getTime() - start) / DAY;
    if (distance >= -1 && distance < 6) return 'spring';
    if (md === dragon) return 'dragon';
    if (md === moon) return 'moon';
  } else {
    try {
      const calendar = new Intl.DateTimeFormat('en-US-u-ca-chinese', {
        timeZone: 'UTC', month: 'numeric', day: 'numeric',
      });
      if (calendar.resolvedOptions().calendar !== 'chinese') return null;
      const lunarDay = (ms: number) => {
        const parts = calendar.formatToParts(ms);
        return Number(parts.find(p => p.type === 'month')?.value) * 100 +
          Number(parts.find(p => p.type === 'day')?.value);
      };
      const today = lunarDay(date.getTime());
      if ((today >= 101 && today <= 106) || lunarDay(date.getTime() + DAY) === 101) return 'spring';
      if (today === 505) return 'dragon';
      if (today === 815) return 'moon';
    } catch { /* Browsers without a Chinese calendar still support fixed holidays. */ }
  }
  return null;
}

export function festivalDay(ms: number) {
  const date = new Date(ms + OFFSET);
  const md = (date.getUTCMonth() + 1) * 100 + date.getUTCDate();
  const year = date.getUTCFullYear() + (md === 1231 ? 1 : 0);
  const active: Festival | null = md === 1231 || md <= 103 ? 'newyear'
    : md >= 1224 && md <= 1226 ? 'winter'
    : lunarFestival(date, md) ?? (md >= 1001 && md <= 1007 ? 'national' : null);
  const next = Math.floor((ms + OFFSET) / DAY + 1) * DAY - OFFSET;
  return { active, year, next };
}

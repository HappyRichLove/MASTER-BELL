/**
 * JAPA ЭКАДАШИ — Ekadashi & Parana Astronomical Engine (v2.0.1)
 * Pure offline Meeus Chapter 25/47 Solar & Lunar longitude + local Sunrise/Sunset
 * for Chelyabinsk and Yekaterinburg (UTC+5). No browser geolocation prompt needed.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.EkadashiEngine = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DEG = Math.PI / 180;
  const RAD = 180 / Math.PI;
  const DAY_MS = 86400000;

  const CITIES = {
    chelyabinsk: {
      id: 'chelyabinsk',
      name: 'Челябинск',
      lat: 55.1644,
      lon: 61.4368,
      tzHours: 5
    },
    ekaterinburg: {
      id: 'ekaterinburg',
      name: 'Екатеринбург',
      lat: 56.8389,
      lon: 60.6057,
      tzHours: 5
    }
  };

  function mod360(x) {
    return ((x % 360) + 360) % 360;
  }

  function julianDay(date) {
    return date.getTime() / DAY_MS + 2440587.5;
  }

  function sunLongitude(jd) {
    const T = (jd - 2451545.0) / 36525.0;
    const L0 = mod360(280.46646 + 36000.76983 * T + 0.0003032 * T * T);
    const M = mod360(357.52911 + 35999.05029 * T - 0.0001537 * T * T);
    const C =
      (1.914602 - 0.004817 * T - 0.000014 * T * T) * Math.sin(M * DEG) +
      (0.019993 - 0.000101 * T) * Math.sin(2 * M * DEG) +
      0.000289 * Math.sin(3 * M * DEG);
    const omega = 125.04 - 1934.136 * T;
    return mod360(L0 + C - 0.00569 - 0.00478 * Math.sin(omega * DEG));
  }

  // Meeus Ch. 47 top 50 lunar longitude terms
  const MOON_TERMS = [
    [0,0,1,0,6288774],[2,0,-1,0,1274027],[2,0,0,0,658314],[0,0,2,0,213618],
    [0,1,0,0,-185116],[0,0,0,2,-114332],[2,0,-2,0,58793],[2,-1,-1,0,57066],
    [2,0,1,0,53322],[2,-1,0,0,45758],[0,1,-1,0,-40923],[1,0,0,0,-34720],
    [0,1,1,0,-30383],[2,0,0,-2,15327],[0,0,1,2,-12528],[0,0,1,-2,10980],
    [4,0,-1,0,10675],[0,0,3,0,10034],[4,0,-2,0,8548],[2,1,-1,0,-7888],
    [2,1,0,0,-6766],[1,0,-1,0,-5163],[1,1,0,0,4987],[2,-1,1,0,4036],
    [2,0,2,0,3994],[4,0,0,0,3861],[2,0,-3,0,3665],[0,1,-2,0,-2689],
    [2,0,-1,2,-2602],[2,-1,-2,0,2390],[1,0,1,0,-2348],[2,-2,0,0,2236],
    [0,1,2,0,-2120],[0,2,0,0,-2069],[2,-2,-1,0,2048],[2,0,1,-2,-1773],
    [2,0,0,2,-1595],[4,-1,-1,0,1215],[0,0,2,2,-1110],[3,0,-1,0,-892],
    [2,1,1,0,-810],[4,-1,-2,0,759],[0,2,-1,0,-713],[2,2,-1,0,-700],
    [2,1,-2,0,691],[2,-1,0,-2,596],[4,0,1,0,549],[0,0,4,0,537],
    [4,-1,0,0,520],[1,0,-2,0,-487]
  ];

  function moonLongitude(jd) {
    const T = (jd - 2451545.0) / 36525.0;
    const T2 = T * T;
    const T3 = T2 * T;
    const T4 = T3 * T;
    const Lp = mod360(218.3164477 + 481267.88123421 * T - 0.0015786 * T2 + T3 / 538841 - T4 / 65194000);
    const D  = mod360(297.8501921 + 445267.1114034 * T - 0.0018819 * T2 + T3 / 545868 - T4 / 113065000);
    const M  = mod360(357.5291092 + 35999.0502909 * T - 0.0001536 * T2 + T3 / 24490000);
    const Mp = mod360(134.9633964 + 477198.8675055 * T + 0.0087414 * T2 + T3 / 69699 - T4 / 14712000);
    const F  = mod360(93.2720950 + 483202.0175233 * T - 0.0036539 * T2 - T3 / 3526000 + T4 / 863310000);
    const A1 = mod360(119.75 + 131.849 * T);
    const A2 = mod360(53.09 + 479264.290 * T);
    const E = 1 - 0.002516 * T - 0.0000074 * T2;
    const E2 = E * E;

    let sumL = 0;
    for (let i = 0; i < MOON_TERMS.length; i++) {
      const [d, m, mp, f, c] = MOON_TERMS[i];
      const fE = Math.abs(m) === 1 ? E : (Math.abs(m) === 2 ? E2 : 1);
      sumL += c * fE * Math.sin((d * D + m * M + mp * Mp + f * F) * DEG);
    }
    sumL += 3958 * Math.sin(A1 * DEG) + 1962 * Math.sin((Lp - F) * DEG) + 318 * Math.sin(A2 * DEG);
    return mod360(Lp + sumL / 1000000 - 0.00478 * Math.sin((125.04452 - 1934.136261 * T) * DEG));
  }

  function lahiriAyanamsa(jd) {
    const T = (jd - 2451545.0) / 36525.0;
    return 23.85305 + 1.39697 * T;
  }

  function phaseAngle(date) {
    const jd = julianDay(date);
    return mod360(moonLongitude(jd) - sunLongitude(jd));
  }

  function tithiIndex(date) {
    return Math.floor(phaseAngle(date) / 12) + 1; // 1..30
  }

  // Standard solar sunrise & sunset (exact match with SunCalc -0.833 deg)
  function getSunTimes(year, month, day, lat, lon, tzHours) {
    const refMs = Date.UTC(year, month - 1, day, 12 - tzHours, 0, 0);
    const d = refMs / DAY_MS - 0.5 + 2440588 - 2451545;
    const lw = -lon * DEG;
    const phi = lat * DEG;
    const J0 = 0.0009;
    const n = Math.round(d - J0 - lw / (2 * Math.PI));
    const Jstar = J0 + lw / (2 * Math.PI) + n;
    const M = (357.5291 + 0.98560028 * Jstar) * DEG;
    const C = (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M)) * DEG;
    const lam = M + C + 102.9372 * DEG + Math.PI;
    const Jtransit = 2451545 + Jstar + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * lam);
    const dec = Math.asin(Math.sin(lam) * Math.sin(23.4397 * DEG));
    const cosW0 = (Math.sin(-0.833 * DEG) - Math.sin(phi) * Math.sin(dec)) / (Math.cos(phi) * Math.cos(dec));
    const clampedCos = Math.max(-0.9999, Math.min(0.9999, cosW0));
    const w0 = Math.acos(clampedCos);
    const Jset = 2451545 + (J0 + (w0 + lw) / (2 * Math.PI) + n) + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * lam);
    const Jrise = Jtransit - (Jset - Jtransit);
    const toDate = (j) => new Date((j + 0.5 - 2440588) * DAY_MS);
    return { sunrise: toDate(Jrise), sunset: toDate(Jset) };
  }

  function findAngleForward(startMs, targetDeg, maxDays = 35) {
    const diff = (ms) => {
      let x = mod360(phaseAngle(new Date(ms)) - targetDeg);
      if (x > 180) x -= 360;
      return x;
    };
    let prev = startMs;
    let prevD = diff(prev);
    const limit = startMs + maxDays * DAY_MS;
    for (let t = prev + 6 * 3600000; t <= limit; t += 6 * 3600000) {
      const curD = diff(t);
      if (prevD < 0 && curD >= 0 && Math.abs(curD - prevD) < 90) {
        let lo = prev;
        let hi = t;
        for (let i = 0; i < 30; i++) {
          const mid = (lo + hi) / 2;
          if (diff(mid) < 0) lo = mid;
          else hi = mid;
        }
        return new Date((lo + hi) / 2);
      }
      prev = t;
      prevD = curD;
    }
    return new Date(startMs);
  }

  function findAngleBackward(startMs, targetDeg, maxDays = 35) {
    const diff = (ms) => {
      let x = mod360(phaseAngle(new Date(ms)) - targetDeg);
      if (x > 180) x -= 360;
      return x;
    };
    let prev = startMs;
    let prevD = diff(prev);
    const limit = startMs - maxDays * DAY_MS;
    for (let t = prev - 6 * 3600000; t >= limit; t -= 6 * 3600000) {
      const curD = diff(t);
      if (curD < 0 && prevD >= 0 && Math.abs(prevD - curD) < 90) {
        let lo = t;
        let hi = prev;
        for (let i = 0; i < 30; i++) {
          const mid = (lo + hi) / 2;
          if (diff(mid) < 0) lo = mid;
          else hi = mid;
        }
        return new Date((lo + hi) / 2);
      }
      prev = t;
      prevD = curD;
    }
    return new Date(startMs);
  }

  const EKADASHI_INFO = {
    'Утпанна': { month: 'Маргаширша (Кришна)', note: 'День рождения Деви Экадаши. Дарует духовную стойкость и очищение ума.' },
    'Мокшада': { month: 'Маргаширша (Шукла)', note: 'День явления Бхагавад-гиты (Гита-джаянти). Освобождает от иллюзий и привязанностей.' },
    'Сапхала': { month: 'Пауша (Кришна)', note: '«Дарующий успех». Помогает довести благие начинания и практику до плода.' },
    'Путрада': { month: 'Пауша (Шукла)', note: 'Благоприятствует чистому продолжению рода, мудрости и семейной гармонии.' },
    'Шаттила': { month: 'Магха (Кришна)', note: 'День шести применений кунжута. Способствует внутреннему очищению и щедрости.' },
    'Джая': { month: 'Магха (Шукла)', note: '«Победоносный». Укрепляет внутреннюю свободу от низших привычек ума.' },
    'Виджая': { month: 'Пхалгуна (Кришна)', note: 'Помогает преодолевать серьёзные внутренние и жизненные препятствия.' },
    'Амалаки': { month: 'Пхалгуна (Шукла)', note: 'Священное время дерева Амалаки; усиливает ясность, силу духа и благодарность.' },
    'Папамочани': { month: 'Чайтра (Кришна)', note: 'Снимает груз прошлых ошибок и приносит лёгкость совести.' },
    'Камада': { month: 'Чайтра (Шукла)', note: 'Исполняет чистые устремления сердца и углубляет медитацию.' },
    'Варутхини': { month: 'Вайшакха (Кришна)', note: 'Оберегает на духовном пути и приносит внутреннее умиротворение.' },
    'Мохини': { month: 'Вайшакха (Шукла)', note: 'Освобождает разум от самообмана (майи) и проясняет видение истины.' },
    'Апара': { month: 'Джьештха (Кришна)', note: 'Наделяет духовным богатством, спокойствием и твёрдостью в джапе.' },
    'Нирджала': { month: 'Джьештха (Шукла)', note: '«Без воды» (Пандава Экадаши). Главный строгий пост года, по плодам равный всем 24 Экадаши.' },
    'Йогини': { month: 'Ашадха (Кришна)', note: 'Очищает тело и ум, поддерживает здоровье и равновесие.' },
    'Девашаяни': { month: 'Ашадха (Шукла)', note: 'Начало Чатурмасьи. Время углубления аскезы, тишины и регулярной мантры.' },
    'Камика': { month: 'Шравана (Кришна)', note: 'Посвящён бескорыстному служению и внутреннему почтению.' },
    'Павитропана': { month: 'Шравана (Шукла)', note: 'Известен также как Шравана Путрада. Очищает намерения и сердце.' },
    'Аджа': { month: 'Бхадрапада (Кришна)', note: 'Возвращает внутреннее достоинство и ясность после трудных периодов.' },
    'Паршва': { month: 'Бхадрапада (Шукла)', note: 'Время внутренней перенастройки и мягкого покоя (Вамана-двадаши следом).' },
    'Индира': { month: 'Ашвина (Кришна)', note: 'Пост с молитвой о благополучии и покое предков.' },
    'Пашанкуша': { month: 'Ашвина (Шукла)', note: 'Обуздывает беспокойные желания ума и направляет внимание вглубь.' },
    'Рама': { month: 'Картика (Кришна)', note: 'Особо священный пост месяца Картика; приносит глубокую тишину сердца.' },
    'Прабодхини': { month: 'Картика (Шукла)', note: 'Завершение Чатурмасьи (Девуттхана). Время пробуждения духовной силы.' },
    'Падмини': { month: 'Адхика-маса (Шукла)', note: 'Редкий Экадаши високосного лунного месяца; обладает особой силой очищения.' },
    'Парама': { month: 'Адхика-маса (Кришна)', note: 'Редкий Экадаши високосного лунного месяца для духовного обновления.' }
  };

  const AMANTA_SHUKLA = [
    'Камада', 'Мохини', 'Нирджала', 'Девашаяни',
    'Павитропана', 'Паршва', 'Пашанкуша', 'Прабодхини',
    'Мокшада', 'Путрада', 'Джая', 'Амалаки'
  ];

  const AMANTA_KRISHNA = [
    'Варутхини', 'Апара', 'Йогини', 'Камика',
    'Аджа', 'Индира', 'Рама', 'Утпанна',
    'Сапхала', 'Шаттила', 'Виджая', 'Папамочани'
  ];

  function resolveEkadashiName(sunriseDate, isShukla) {
    const prevNewMoon = findAngleBackward(sunriseDate.getTime(), 0);
    const nextNewMoon = findAngleForward(sunriseDate.getTime(), 0);
    const jdStart = julianDay(prevNewMoon);
    const jdEnd = julianDay(nextNewMoon);
    const signStart = Math.floor(mod360(sunLongitude(jdStart) - lahiriAyanamsa(jdStart)) / 30);
    const signEnd = Math.floor(mod360(sunLongitude(jdEnd) - lahiriAyanamsa(jdEnd)) / 30);

    if (signStart === signEnd) {
      return isShukla ? 'Падмини' : 'Парама';
    }
    return isShukla ? AMANTA_SHUKLA[signEnd] : AMANTA_KRISHNA[signEnd];
  }

  function formatCityTime(date, tzHours) {
    const d = new Date(date.getTime() + tzHours * 3600000);
    const hh = String(d.getUTCHours()).padStart(2, '0');
    const mm = String(d.getUTCMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
  }

  function formatCityDateShort(date, tzHours) {
    const d = new Date(date.getTime() + tzHours * 3600000);
    const months = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
    return `${d.getUTCDate()} ${months[d.getUTCMonth()]}`;
  }

  function dateKeyUTCPlus(y, m, day) {
    return `${y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }

  function getTodayKeyForCity(cityId, now = new Date()) {
    const city = CITIES[cityId] || CITIES.chelyabinsk;
    const local = new Date(now.getTime() + city.tzHours * 3600000);
    return dateKeyUTCPlus(local.getUTCFullYear(), local.getUTCMonth() + 1, local.getUTCDate());
  }

  function getCurrentTithiStatus(now = new Date()) {
    const t = tithiIndex(now);
    const isShukla = t <= 15;
    const paksha = isShukla ? 'Шукла (растущая)' : 'Кришна (убывающая)';
    const numInPaksha = isShukla ? t : (t - 15);
    const names = [
      '', 'Пратипада', 'Двитья', 'Тритья', 'Чатуртхи', 'Панчами',
      'Шаштхи', 'Саптами', 'Аштами', 'Навами', 'Дашами',
      'Экадаши', 'Двадаши', 'Трайодаши', 'Чатурдаши', isShukla ? 'Пурнима' : 'Амавасья'
    ];
    return {
      index: t,
      isEkadashiTithi: t === 11 || t === 26,
      isDwadashiTithi: t === 12 || t === 27,
      label: `${paksha} • ${numInPaksha}-й лунный день (${names[numInPaksha] || ''})`
    };
  }

  /**
   * Computes Vaishnava (Shuddha / Arunodaya-verified) Ekadashi dates + local Parana windows.
   */
  function computeEkadashiList(cityId, startDate = new Date(), daysAhead = 370) {
    const city = CITIES[cityId] || CITIES.chelyabinsk;
    const startLocal = new Date(startDate.getTime() + city.tzHours * 3600000);
    // Start 2 days earlier so "today" or yesterday's Parana is always included smoothly
    const baseMs = Date.UTC(startLocal.getUTCFullYear(), startLocal.getUTCMonth(), startLocal.getUTCDate() - 2);
    const results = [];
    const seenKeys = new Set();

    for (let offset = 0; offset <= daysAhead + 2; offset++) {
      const cur = new Date(baseMs + offset * DAY_MS);
      const y = cur.getUTCFullYear();
      const m = cur.getUTCMonth() + 1;
      const day = cur.getUTCDate();

      const times = getSunTimes(y, m, day, city.lat, city.lon, city.tzHours);
      const sr = times.sunrise;
      const arunodaya = new Date(sr.getTime() - 96 * 60000);
      const tA = tithiIndex(arunodaya);
      const tS = tithiIndex(sr);

      const prevDt = new Date(cur.getTime() - DAY_MS);
      const prevTimes = getSunTimes(
        prevDt.getUTCFullYear(),
        prevDt.getUTCMonth() + 1,
        prevDt.getUTCDate(),
        city.lat,
        city.lon,
        city.tzHours
      );
      const prevTA = tithiIndex(new Date(prevTimes.sunrise.getTime() - 96 * 60000));
      const prevTS = tithiIndex(prevTimes.sunrise);

      // Vaishnava Shuddha Ekadashi rules:
      // 1) Pure Ekadashi covering Arunodaya (sunrise - 96m) & Sunrise
      // 2) Viddha on previous day -> shifted to today (Mahadvadashi)
      // 3) Kshay (skipped Ekadashi between previous and current sunrise)
      const isPure = (tA === 11 && tS === 11) || (tA === 26 && tS === 26);
      const isShiftedViddha =
        ((prevTS === 11 && prevTA === 10) || (prevTS === 26 && prevTA === 25)) &&
        (tS === 11 || tS === 12 || tS === 26 || tS === 27);
      const isSkipped = (prevTS === 10 && tS === 12) || (prevTS === 25 && tS === 27);

      if (!isPure && !isShiftedViddha && !isSkipped) continue;

      const dateKey = dateKeyUTCPlus(y, m, day);
      if (seenKeys.has(dateKey)) continue;
      seenKeys.add(dateKey);

      const isShukla = tS <= 15;
      const startDeg = isShukla ? 120 : 300;
      const endDeg = isShukla ? 132 : 312;
      const dwadEndDeg = isShukla ? 144 : 324;

      const ekaStart = findAngleBackward(sr.getTime() + 12 * 3600000, startDeg, 5);
      const ekaEnd = findAngleForward(ekaStart.getTime() + 3600000, endDeg, 5);
      const dwadEnd = findAngleForward(ekaEnd.getTime() + 3600000, dwadEndDeg, 5);

      const hariVasaraEnd = new Date(ekaEnd.getTime() + 0.25 * (dwadEnd.getTime() - ekaEnd.getTime()));

      const nextDt = new Date(cur.getTime() + DAY_MS);
      const nextSun = getSunTimes(
        nextDt.getUTCFullYear(),
        nextDt.getUTCMonth() + 1,
        nextDt.getUTCDate(),
        city.lat,
        city.lon,
        city.tzHours
      );

      const paranaStart = new Date(Math.max(nextSun.sunrise.getTime(), hariVasaraEnd.getTime()));
      const oneThirdDay = new Date(nextSun.sunrise.getTime() + (nextSun.sunset.getTime() - nextSun.sunrise.getTime()) / 3);
      let paranaEnd = paranaStart < oneThirdDay
        ? new Date(Math.min(dwadEnd.getTime(), oneThirdDay.getTime()))
        : new Date(Math.min(dwadEnd.getTime(), nextSun.sunset.getTime()));

      if (paranaEnd <= paranaStart) {
        paranaEnd = dwadEnd > paranaStart ? dwadEnd : new Date(paranaStart.getTime() + 2 * 3600000);
      }

      const name = resolveEkadashiName(sr, isShukla);
      const meta = EKADASHI_INFO[name] || { month: '', note: 'День очищения, поста и внимательной джапы.' };

      const weekdays = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
      const weekday = weekdays[new Date(Date.UTC(y, m - 1, day)).getUTCDay()];
      const monthsFull = [
        'января', 'февраля', 'марта', 'апреля', 'мая', 'июня',
        'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'
      ];

      results.push({
        dateKey,
        paranaDateKey: dateKeyUTCPlus(nextDt.getUTCFullYear(), nextDt.getUTCMonth() + 1, nextDt.getUTCDate()),
        dateLabel: `${day} ${monthsFull[m - 1]} ${y}`,
        weekday,
        name,
        fullName: `${name} Экадаши`,
        paksha: isShukla ? 'Шукла (растущая луна)' : 'Кришна (убывающая луна)',
        month: meta.month,
        note: meta.note,
        isMahadvadashi: isShiftedViddha || isSkipped,
        sunriseTime: formatCityTime(sr, city.tzHours),
        sunsetTime: formatCityTime(times.sunset, city.tzHours),
        ekaStartLabel: `${formatCityDateShort(ekaStart, city.tzHours)} ${formatCityTime(ekaStart, city.tzHours)}`,
        ekaEndLabel: `${formatCityDateShort(ekaEnd, city.tzHours)} ${formatCityTime(ekaEnd, city.tzHours)}`,
        paranaDateLabel: `${nextDt.getUTCDate()} ${monthsFull[nextDt.getUTCMonth()]}`,
        paranaWindow: `${formatCityTime(paranaStart, city.tzHours)} – ${formatCityTime(paranaEnd, city.tzHours)}`,
        nextSunriseTime: formatCityTime(nextSun.sunrise, city.tzHours),
        paranaStartIso: paranaStart.toISOString(),
        paranaEndIso: paranaEnd.toISOString(),
        cityId: city.id,
        cityName: city.name
      });
    }

    return results;
  }

  function buildICS(ekadashiList, cityName) {
    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//JAPA EKADASHI//Ural Calendar//RU',
      'CALSCALE:GREGORIAN',
      `X-WR-CALNAME:Экадаши (${cityName})`
    ];
    for (const item of ekadashiList) {
      const compactDate = item.dateKey.replace(/-/g, '');
      const nextCompact = item.paranaDateKey.replace(/-/g, '');
      lines.push(
        'BEGIN:VEVENT',
        `UID:ekadashi-${compactDate}-${item.cityId}@japa-ekadashi`,
        `DTSTART;VALUE=DATE:${compactDate}`,
        `DTEND;VALUE=DATE:${nextCompact}`,
        `SUMMARY:${item.fullName} (${cityName})`,
        `DESCRIPTION:Титхи: ${item.ekaStartLabel} — ${item.ekaEndLabel}\\nПаран ${item.paranaDateLabel}: ${item.paranaWindow}\\n${item.note}`,
        'END:VEVENT'
      );
    }
    lines.push('END:VCALENDAR');
    return lines.join('\r\n');
  }

  return {
    CITIES,
    computeEkadashiList,
    getCurrentTithiStatus,
    getTodayKeyForCity,
    buildICS,
    tithiIndex
  };
});

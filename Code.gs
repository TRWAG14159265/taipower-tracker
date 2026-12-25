/**
 * 台電每日發電比例與碳排放強度追蹤 — Google Apps Script（v2：每5分鐘收集＋碳排＋Gmail 日報/週報/破紀錄）
 *
 * 資料來源：https://service.taipower.com.tw/data/opendata/apply/file/d006001/001.json
 * （官方開放資料，每 10 分鐘更新之各機組即時發電量，單位 MW）
 *
 * 主要功能：
 * 1. collectSnapshot() — 每 5 分鐘抓取並依 HH:mm 去重，累積至「台電發電比例追蹤/YYYY-MM/YYYY-MM-DD.csv / .json」
 *    （含即時碳排強度 kg CO₂e/kWh，採用 IPCC 生命週期中位數，儲能不重複計排）
 * 2. summarizeToday() — 每日約 23:55（Asia/Taipei）結算當日摘要、更新 daily_summary.csv（avg_load_mw × 24 估算全日電量），
 *    比對歷史紀錄判斷是否破紀錄，並寄出 HTML 卡片式 Gmail 日報（含 7 日迷你趨勢圖表）
 * 3. sendWeeklyReport() — 每週一約 08:00（Asia/Taipei）寄出上週 7 日趨勢週報
 * 4. setupTriggers() — 一次建立三條排程（每 5 分鐘收集、每日 23:55 日報、每週一 08:00 週報）
 *
 * 升級啟用步驟（只需做一次）：
 * 1. 覆蓋貼上並儲存（Ctrl+S）。
 * 2. 執行一次 `testSendReport()`（會自動用最新完整一日觸發 Gmail 授權並寄出預覽信）。
 * 3. 執行一次 `setupTriggers()`（會清除舊觸發器並建立新的三條排程）。
 */

const CONFIG = {
  ROOT_FOLDER_NAME: '台電發電比例追蹤',
  TIMEZONE: 'Asia/Taipei',
  OPENDATA_URL: 'https://service.taipower.com.tw/data/opendata/apply/file/d006001/001.json',
  SUMMARY_FILENAME: 'daily_summary.csv',
  UTF8_BOM: '\uFEFF',
  // 留空則自動寄給目前帳號（jenweichen@gmail.com）
  REPORT_EMAIL: '',
  // IPCC 生命週期中位數排放係數（kg CO₂e / kWh）
  EMISSION_FACTORS: {
    '燃煤': 0.82,
    '民營電廠-燃煤': 0.82,
    '燃料油': 0.74,
    '輕油': 0.74,
    '汽電共生': 0.55,
    '燃氣': 0.49,
    '民營電廠-燃氣': 0.49,
    '核能': 0.012,
    '太陽能': 0,
    '風力': 0,
    '水力': 0,
    '其它再生能源': 0,
  },
  RENEWABLE_FUELS: ['太陽能', '風力', '水力', '其它再生能源'],
  STORAGE_FUELS: ['儲能', '儲能負載'],
  FUEL_ORDER: [
    '核能',
    '燃氣',
    '民營電廠-燃氣',
    '燃煤',
    '民營電廠-燃煤',
    '汽電共生',
    '燃料油',
    '輕油',
    '太陽能',
    '風力',
    '水力',
    '儲能',
    '其它再生能源',
    '儲能負載',
  ],
};

/**
 * 每 5 分鐘執行：抓取最新快照並依 HH:mm 去重合併至當日 CSV / JSON
 */
function collectSnapshot() {
  const resp = UrlFetchApp.fetch(CONFIG.OPENDATA_URL, {
    method: 'get',
    muteHttpExceptions: true,
  });
  const code = resp.getResponseCode();
  if (code !== 200) {
    throw new Error(`抓取台電開放資料失敗（HTTP ${code}）`);
  }

  const payload = JSON.parse(resp.getContentText('UTF-8').replace(/^\uFEFF/, ''));
  const rawDateTime = String(payload.DateTime || '').trim();
  if (!rawDateTime || rawDateTime.length < 16) {
    throw new Error(`無法解析 DateTime 欄位：${rawDateTime}`);
  }

  const dateStr = rawDateTime.slice(0, 10);
  const monthStr = rawDateTime.slice(0, 7);
  const timeStr = rawDateTime.slice(11, 16);

  const fuelSums = {};
  CONFIG.FUEL_ORDER.forEach((k) => (fuelSums[k] = 0));

  const rows = Array.isArray(payload.aaData) ? payload.aaData : [];
  rows.forEach((item) => {
    const unitName = String(item['機組名稱'] || '').trim();
    if (!unitName || unitName === '小計') return;

    const fuelType = normalizeFuelType_(item['機組類型']);
    if (!fuelType) return;

    const val = parseFloat(String(item['淨發電量(MW)'] || '').replace(/,/g, '').trim());
    if (isNaN(val)) return;

    const signedVal = fuelType === '儲能負載' && val > 0 ? -val : val;
    fuelSums[fuelType] = (fuelSums[fuelType] || 0) + signedVal;
  });

  const activeFuelCols = CONFIG.FUEL_ORDER.filter(
    (k) => fuelSums[k] !== 0 || (k !== '核能' && k !== '輕油')
  );
  Object.keys(fuelSums).forEach((k) => {
    if (!activeFuelCols.includes(k) && fuelSums[k] !== 0) activeFuelCols.push(k);
  });

  const snapshot = { 時間: timeStr };
  let totalMw = 0;
  activeFuelCols.forEach((k) => {
    const rounded = round2_(fuelSums[k] || 0);
    snapshot[k] = rounded;
    totalMw += rounded;
  });
  snapshot['總計_MW'] = round2_(totalMw);
  snapshot['碳排強度_kg_kWh'] = calcCarbonIntensity_(snapshot);

  const rootFolder = getOrCreateFolder_(DriveApp.getRootFolder(), CONFIG.ROOT_FOLDER_NAME);
  const monthFolder = getOrCreateFolder_(rootFolder, monthStr);

  const jsonName = `${dateStr}.json`;
  const existingJsonFile = findFileByName_(monthFolder, jsonName);
  const recordsByTime = {};
  const colSet = new Set(['時間', ...activeFuelCols, '總計_MW', '碳排強度_kg_kWh']);

  if (existingJsonFile) {
    try {
      const existingData = JSON.parse(existingJsonFile.getBlob().getDataAsString('UTF-8'));
      (existingData.columns || []).forEach((c) => colSet.add(c));
      (existingData.records || []).forEach((rec) => {
        if (rec['時間']) recordsByTime[rec['時間']] = rec;
      });
    } catch (err) {
      Logger.log('警告：讀取既有 JSON 失敗，將重新建立：%s', err);
    }
  }
  recordsByTime[timeStr] = snapshot;

  colSet.delete('時間');
  colSet.delete('總計_MW');
  colSet.delete('碳排強度_kg_kWh');
  const columns = ['時間', ...Array.from(colSet), '總計_MW', '碳排強度_kg_kWh'];

  const sortedTimes = Object.keys(recordsByTime).sort();
  const records = sortedTimes.map((t) => {
    const src = recordsByTime[t];
    const clean = {};
    columns.forEach((c) => {
      if (c === '碳排強度_kg_kWh') {
        clean[c] = src[c] !== undefined ? Number(src[c]) : calcCarbonIntensity_(src);
      } else {
        clean[c] = src[c] !== undefined ? src[c] : 0;
      }
    });
    return clean;
  });

  const summary = computeSummary_(records, columns);
  const jsonPayload = {
    date: dateStr,
    timezone: CONFIG.TIMEZONE,
    updated_at: Utilities.formatDate(new Date(), CONFIG.TIMEZONE, "yyyy-MM-dd'T'HH:mm:ssXXX"),
    latest_data_time: rawDateTime,
    source_url: CONFIG.OPENDATA_URL,
    unit: 'MW',
    carbon_method: 'IPCC lifecycle median (kg CO2e/kWh), storage excluded',
    interval_minutes: 10,
    sample_count: records.length,
    columns,
    summary,
    records,
  };

  upsertTextFile_(monthFolder, jsonName, JSON.stringify(jsonPayload, null, 2), MimeType.PLAIN_TEXT);
  const csvContent = CONFIG.UTF8_BOM + buildCsvFromRecords_(records, columns);
  upsertTextFile_(monthFolder, `${dateStr}.csv`, csvContent, MimeType.CSV);

  Logger.log(
    '[%s %s] 已記錄！累積 %s 筆 | 淨發電: %s MW | 碳排: %s kg/kWh | 尖峰: %s MW (%s)',
    dateStr,
    timeStr,
    records.length,
    snapshot['總計_MW'],
    snapshot['碳排強度_kg_kWh'],
    summary.peak_load_mw,
    summary.peak_time
  );
}

/**
 * 每日 23:55 執行：結算今日摘要、更新 daily_summary.csv 並寄送 HTML 日報
 */
function summarizeToday() {
  const dateStr = Utilities.formatDate(new Date(), CONFIG.TIMEZONE, 'yyyy-MM-dd');
  summarizeAndEmail_(dateStr, true);
}

/**
 * 測試函式：用昨日完整資料重新結算並立即寄出一封預覽日報（順便完成 Gmail 授權）
 */
function testSendReport() {
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const dateStr = Utilities.formatDate(yesterday, CONFIG.TIMEZONE, 'yyyy-MM-dd');
  summarizeAndEmail_(dateStr, true);
}

/**
 * 每週一早上約 08:00 執行：寄送過去 7 日趨勢週報
 */
function sendWeeklyReport() {
  const rootFolder = getOrCreateFolder_(DriveApp.getRootFolder(), CONFIG.ROOT_FOLDER_NAME);
  const allRows = readSummaryRows_(rootFolder);
  if (allRows.length === 0) {
    Logger.log('daily_summary.csv 尚無資料，略過週報');
    return;
  }

  const recent7 = allRows.slice(-7);
  const startDate = recent7[0].date;
  const endDate = recent7[recent7.length - 1].date;

  const avgCarbon = avgOf_(recent7, 'avg_carbon_kg_per_kwh');
  const avgRenewable = avgOf_(recent7, 'renewable_pct');
  const avgLoad = avgOf_(recent7, 'avg_load_mw');
  const maxPeakRow = maxBy_(recent7, 'peak_load_mw');
  const minCarbonRow = minBy_(recent7, 'avg_carbon_kg_per_kwh');
  const maxRenRow = maxBy_(recent7, 'renewable_pct');

  const html = buildWeeklyEmailHtml_({
    startDate,
    endDate,
    recent7,
    avgCarbon,
    avgRenewable,
    avgLoad,
    maxPeakRow,
    minCarbonRow,
    maxRenRow,
    folderUrl: rootFolder.getUrl(),
  });

  const recipient = getRecipient_();
  const subject = `📊 台電每週電力與碳排週報（${startDate} ~ ${endDate}）`;
  MailApp.sendEmail({ to: recipient, subject, htmlBody: html });
  Logger.log('已寄送週報至 %s：%s', recipient, subject);
}

/**
 * 一次建立三條自動排程（會先清除舊的同名觸發條件，避免重複）：
 * 1. 每 5 分鐘執行 collectSnapshot（提高覆蓋率，接近 144/144 筆）
 * 2. 每日約 23:55（Asia/Taipei）執行 summarizeToday（結算＋日報）
 * 3. 每週一約 08:00（Asia/Taipei）執行 sendWeeklyReport（週報）
 */
function setupTriggers() {
  const targets = ['collectSnapshot', 'summarizeToday', 'sendWeeklyReport'];
  ScriptApp.getProjectTriggers().forEach((t) => {
    if (targets.includes(t.getHandlerFunction())) {
      ScriptApp.deleteTrigger(t);
    }
  });

  ScriptApp.newTrigger('collectSnapshot')
    .timeBased()
    .everyMinutes(5)
    .create();

  ScriptApp.newTrigger('summarizeToday')
    .timeBased()
    .everyDays(1)
    .atHour(23)
    .nearMinute(55)
    .inTimezone(CONFIG.TIMEZONE)
    .create();

  ScriptApp.newTrigger('sendWeeklyReport')
    .timeBased()
    .onWeekDay(ScriptApp.WeekDay.MONDAY)
    .atHour(8)
    .inTimezone(CONFIG.TIMEZONE)
    .create();

  Logger.log('已建立三條排程：collectSnapshot（每 5 分鐘）、summarizeToday（每日約 23:55）、sendWeeklyReport（每週一約 08:00）');
}

function summarizeAndEmail_(dateStr, sendEmail) {
  const monthStr = dateStr.slice(0, 7);
  const rootFolder = getOrCreateFolder_(DriveApp.getRootFolder(), CONFIG.ROOT_FOLDER_NAME);
  const monthFolder = findFolderByName_(rootFolder, monthStr);
  if (!monthFolder) throw new Error(`找不到月份資料夾：${monthStr}`);

  const jsonFile = findFileByName_(monthFolder, `${dateStr}.json`);
  if (!jsonFile) throw new Error(`找不到當日檔案：${dateStr}.json`);

  const data = JSON.parse(jsonFile.getBlob().getDataAsString('UTF-8'));
  const records = (data.records || []).map((rec) => ({
    ...rec,
    '碳排強度_kg_kWh': rec['碳排強度_kg_kWh'] !== undefined ? Number(rec['碳排強度_kg_kWh']) : calcCarbonIntensity_(rec),
  }));
  const columns = data.columns || [];
  if (!columns.includes('碳排強度_kg_kWh')) columns.push('碳排強度_kg_kWh');

  const summary = computeSummary_(records, columns);
  data.columns = columns;
  data.records = records;
  data.summary = summary;
  upsertTextFile_(monthFolder, `${dateStr}.json`, JSON.stringify(data, null, 2), MimeType.PLAIN_TEXT);

  const csvFile = upsertTextFile_(
    monthFolder,
    `${dateStr}.csv`,
    CONFIG.UTF8_BOM + buildCsvFromRecords_(records, columns),
    MimeType.CSV
  );

  // 先讀舊總表用於判斷「破紀錄」與「昨日比較」
  const priorRows = readSummaryRows_(rootFolder).filter((r) => r.date < dateStr);
  const prevRow = priorRows.length > 0 ? priorRows[priorRows.length - 1] : null;
  const recordsBroken = detectRecords_(summary, priorRows);

  // 寫回 daily_summary.csv
  upsertDailySummary_(rootFolder, dateStr, records.length, summary);
  const allRows = readSummaryRows_(rootFolder);
  const recent7 = allRows.filter((r) => r.date <= dateStr).slice(-7);

  if (sendEmail) {
    const html = buildDailyEmailHtml_({
      dateStr,
      sampleCount: records.length,
      summary,
      prevRow,
      recordsBroken,
      recent7,
      csvUrl: csvFile.getUrl(),
      jsonUrl: jsonFile.getUrl(),
      folderUrl: rootFolder.getUrl(),
    });
    const badge = recordsBroken.length > 0 ? '🏆 創紀錄｜' : '';
    const subject = `${badge}⚡ 台電日報 ${dateStr}｜碳排 ${summary.avg_carbon_kg_per_kwh} kg/kWh｜綠能 ${summary.renewable_pct}%`;
    const recipient = getRecipient_();
    MailApp.sendEmail({ to: recipient, subject, htmlBody: html });
    Logger.log('已寄送日報至 %s：%s', recipient, subject);
  }

  Logger.log(
    '[%s] 結算完成！%s 筆 | 估算全日電量: %s MWh | 平均: %s MW | 尖峰: %s MW (%s) | 碳排: %s kg/kWh | 綠能: %s%%',
    dateStr,
    records.length,
    summary.total_energy_mwh,
    summary.avg_load_mw,
    summary.peak_load_mw,
    summary.peak_time,
    summary.avg_carbon_kg_per_kwh,
    summary.renewable_pct
  );
}

function calcCarbonIntensity_(record) {
  let emissionsKg = 0; // 每小時排放（kg CO₂e/h，因 MW × 1000 × kg/kWh）
  let genMw = 0;
  Object.keys(CONFIG.EMISSION_FACTORS).forEach((fuel) => {
    const mw = Math.max(Number(record[fuel] || 0), 0);
    if (mw > 0) {
      genMw += mw;
      emissionsKg += mw * 1000 * CONFIG.EMISSION_FACTORS[fuel];
    }
  });
  if (genMw <= 0) return 0;
  return round3_(emissionsKg / (genMw * 1000));
}

function computeSummary_(records, columns) {
  const fuelCols = columns.filter((c) => c !== '時間' && c !== '總計_MW' && c !== '碳排強度_kg_kWh');
  const fuelSums = {};
  fuelCols.forEach((c) => (fuelSums[c] = 0));

  let totalSumMw = 0;
  let peakLoadMw = -Infinity;
  let peakTime = '';
  let maxWindMw = 0;
  let maxSolarMw = 0;

  let totalEmissionsWeight = 0;
  let totalGenForCarbon = 0;
  let minCarbon = Infinity;
  let minCarbonTime = '';
  let maxCarbon = -Infinity;
  let maxCarbonTime = '';

  records.forEach((rec) => {
    const t = rec['時間'] || '';
    const rowTotal = Number(rec['總計_MW'] || 0);
    totalSumMw += rowTotal;
    if (rowTotal > peakLoadMw) {
      peakLoadMw = rowTotal;
      peakTime = t;
    }

    const windMw = Number(rec['風力'] || 0);
    const solarMw = Number(rec['太陽能'] || 0);
    if (windMw > maxWindMw) maxWindMw = windMw;
    if (solarMw > maxSolarMw) maxSolarMw = solarMw;

    let rowGenForCarbon = 0;
    let rowEmissions = 0;
    fuelCols.forEach((c) => {
      const mw = Number(rec[c] || 0);
      fuelSums[c] += mw;
      if (CONFIG.EMISSION_FACTORS[c] !== undefined && mw > 0) {
        rowGenForCarbon += mw;
        rowEmissions += mw * CONFIG.EMISSION_FACTORS[c];
      }
    });

    totalGenForCarbon += rowGenForCarbon;
    totalEmissionsWeight += rowEmissions;
    const rowCarbon = rowGenForCarbon > 0 ? round3_(rowEmissions / rowGenForCarbon) : 0;
    if (rowCarbon > 0 && rowCarbon < minCarbon) {
      minCarbon = rowCarbon;
      minCarbonTime = t;
    }
    if (rowCarbon > maxCarbon) {
      maxCarbon = rowCarbon;
      maxCarbonTime = t;
    }
  });

  const sampleCount = records.length || 1;
  const avgLoadMw = round2_(totalSumMw / sampleCount);
  // 改以平均負載 × 24h 估算完整日發電量，避免偶爾漏時段造成跨日比較偏差
  const totalEnergyMwh = round2_(avgLoadMw * 24);
  const avgCarbon = totalGenForCarbon > 0 ? round3_(totalEmissionsWeight / totalGenForCarbon) : 0;

  const positiveSumMw = fuelCols.reduce((acc, c) => acc + Math.max(fuelSums[c], 0), 0);
  let renewablePct = 0;
  const byFuel = fuelCols.map((c) => {
    const avgMw = round2_(fuelSums[c] / sampleCount);
    const sharePct = positiveSumMw > 0 ? round2_((fuelSums[c] / positiveSumMw) * 100) : 0;
    if (CONFIG.RENEWABLE_FUELS.includes(c)) renewablePct += sharePct;
    return {
      fuel: c,
      energy_mwh: round2_(avgMw * 24),
      avg_mw: avgMw,
      share_pct: sharePct,
    };
  });

  return {
    total_energy_mwh: totalEnergyMwh,
    avg_load_mw: avgLoadMw,
    peak_load_mw: peakLoadMw === -Infinity ? 0 : round2_(peakLoadMw),
    peak_time: peakTime,
    avg_carbon_kg_per_kwh: avgCarbon,
    min_carbon_kg_per_kwh: minCarbon === Infinity ? 0 : minCarbon,
    min_carbon_time: minCarbonTime,
    max_carbon_kg_per_kwh: maxCarbon === -Infinity ? 0 : maxCarbon,
    max_carbon_time: maxCarbonTime,
    renewable_pct: round2_(renewablePct),
    max_wind_mw: round2_(maxWindMw),
    max_solar_mw: round2_(maxSolarMw),
    by_fuel: byFuel,
  };
}

function detectRecords_(summary, priorRows) {
  if (!priorRows || priorRows.length === 0) return [];
  const broken = [];

  const minPrevCarbon = Math.min(...priorRows.map((r) => numOr_(r.avg_carbon_kg_per_kwh, Infinity)));
  if (summary.avg_carbon_kg_per_kwh > 0 && summary.avg_carbon_kg_per_kwh < minPrevCarbon) {
    broken.push(`最低日均碳排強度：${summary.avg_carbon_kg_per_kwh} kg/kWh（舊紀錄 ${minPrevCarbon}）`);
  }

  const maxPrevRen = Math.max(...priorRows.map((r) => numOr_(r.renewable_pct, -Infinity)));
  if (isFinite(maxPrevRen) && summary.renewable_pct > maxPrevRen) {
    broken.push(`最高綠能占比：${summary.renewable_pct}%（舊紀錄 ${maxPrevRen}%）`);
  }

  const maxPrevWind = Math.max(...priorRows.map((r) => numOr_(r.max_wind_mw, -Infinity)));
  if (isFinite(maxPrevWind) && summary.max_wind_mw > maxPrevWind) {
    broken.push(`最高風力發電：${summary.max_wind_mw} MW（舊紀錄 ${maxPrevWind} MW）`);
  }

  const maxPrevSolar = Math.max(...priorRows.map((r) => numOr_(r.max_solar_mw, -Infinity)));
  if (isFinite(maxPrevSolar) && summary.max_solar_mw > maxPrevSolar) {
    broken.push(`最高太陽能發電：${summary.max_solar_mw} MW（舊紀錄 ${maxPrevSolar} MW）`);
  }

  const maxPrevPeak = Math.max(...priorRows.map((r) => numOr_(r.peak_load_mw, -Infinity)));
  if (isFinite(maxPrevPeak) && summary.peak_load_mw > maxPrevPeak) {
    broken.push(`最高尖峰負載：${summary.peak_load_mw} MW（舊紀錄 ${maxPrevPeak} MW）`);
  }

  return broken;
}

function readSummaryRows_(rootFolder) {
  const existing = findFileByName_(rootFolder, CONFIG.SUMMARY_FILENAME);
  if (!existing) return [];
  const content = existing.getBlob().getDataAsString('UTF-8').replace(/^\uFEFF/, '');
  const table = Utilities.parseCsv(content);
  if (table.length < 2) return [];

  const headers = table[0].map((h) => String(h).trim());
  const rows = [];
  for (let i = 1; i < table.length; i++) {
    const vals = table[i];
    if (!vals || vals.length === 0) continue;
    const obj = {};
    headers.forEach((h, idx) => {
      obj[h] = vals[idx] !== undefined ? String(vals[idx]).trim() : '';
    });
    if (obj.date) rows.push(obj);
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date));
}

function upsertDailySummary_(rootFolder, dateStr, sampleCount, summary) {
  const baseFields = [
    'date',
    'sample_count',
    'total_energy_mwh',
    'avg_load_mw',
    'peak_load_mw',
    'peak_time',
    'avg_carbon_kg_per_kwh',
    'min_carbon_kg_per_kwh',
    'min_carbon_time',
    'max_carbon_kg_per_kwh',
    'max_carbon_time',
    'renewable_pct',
    'max_wind_mw',
    'max_solar_mw',
  ];
  const fuelFields = summary.by_fuel.map((f) => `${f.fuel}_pct`);
  const fieldnames = [...baseFields, ...fuelFields];

  const rowsByDate = {};
  const existing = findFileByName_(rootFolder, CONFIG.SUMMARY_FILENAME);
  if (existing) {
    const content = existing.getBlob().getDataAsString('UTF-8').replace(/^\uFEFF/, '');
    const table = Utilities.parseCsv(content);
    if (table.length > 0) {
      const headers = table[0].map((h) => String(h).trim());
      headers.forEach((h) => {
        if (h && !fieldnames.includes(h)) fieldnames.push(h);
      });
      for (let i = 1; i < table.length; i++) {
        const vals = table[i];
        if (!vals || vals.length === 0) continue;
        const obj = {};
        headers.forEach((h, idx) => {
          obj[h] = vals[idx] !== undefined ? vals[idx] : '';
        });
        if (obj.date) rowsByDate[String(obj.date).trim()] = obj;
      }
    }
  }

  const newRow = {
    date: dateStr,
    sample_count: sampleCount,
    total_energy_mwh: summary.total_energy_mwh,
    avg_load_mw: summary.avg_load_mw,
    peak_load_mw: summary.peak_load_mw,
    peak_time: summary.peak_time,
    avg_carbon_kg_per_kwh: summary.avg_carbon_kg_per_kwh,
    min_carbon_kg_per_kwh: summary.min_carbon_kg_per_kwh,
    min_carbon_time: summary.min_carbon_time,
    max_carbon_kg_per_kwh: summary.max_carbon_kg_per_kwh,
    max_carbon_time: summary.max_carbon_time,
    renewable_pct: summary.renewable_pct,
    max_wind_mw: summary.max_wind_mw,
    max_solar_mw: summary.max_solar_mw,
  };
  summary.by_fuel.forEach((f) => {
    newRow[`${f.fuel}_pct`] = f.share_pct;
  });
  rowsByDate[dateStr] = newRow;

  const sortedDates = Object.keys(rowsByDate).sort();
  const outLines = [fieldnames.map(csvEscape_).join(',')];
  sortedDates.forEach((d) => {
    const row = rowsByDate[d];
    outLines.push(fieldnames.map((h) => csvEscape_(row[h] !== undefined ? row[h] : '')).join(','));
  });

  upsertTextFile_(rootFolder, CONFIG.SUMMARY_FILENAME, CONFIG.UTF8_BOM + outLines.join('\r\n') + '\r\n', MimeType.CSV);
}

function buildDailyEmailHtml_(ctx) {
  const { dateStr, sampleCount, summary, prevRow, recordsBroken, recent7, csvUrl, jsonUrl, folderUrl } = ctx;
  const deltaCarbon = prevRow && prevRow.avg_carbon_kg_per_kwh
    ? formatDelta_(summary.avg_carbon_kg_per_kwh - Number(prevRow.avg_carbon_kg_per_kwh), ' kg/kWh', true)
    : '首筆紀錄';
  const deltaRen = prevRow && prevRow.renewable_pct
    ? formatDelta_(summary.renewable_pct - Number(prevRow.renewable_pct), '%', false)
    : '首筆紀錄';
  const deltaPeak = prevRow && prevRow.peak_load_mw
    ? formatDelta_(summary.peak_load_mw - Number(prevRow.peak_load_mw), ' MW', false)
    : '首筆紀錄';

  const recordBanner = recordsBroken.length > 0
    ? `<div style="background:#fff7e6;border:1px solid #ffd591;border-radius:8px;padding:12px 16px;margin-bottom:16px;">
         <div style="font-weight:700;color:#d46b08;margin-bottom:4px;">🏆 今日創下新紀錄！</div>
         <ul style="margin:0;padding-left:18px;color:#873800;font-size:13px;">
           ${recordsBroken.map((r) => `<li>${r}</li>`).join('')}
         </ul>
       </div>`
    : '';

  const fuelRows = [...summary.by_fuel]
    .sort((a, b) => b.share_pct - a.share_pct)
    .map(
      (f) => `<tr>
        <td style="padding:6px 8px;border-bottom:1px solid #eee;">${f.fuel}</td>
        <td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:right;">${formatNum_(f.avg_mw)}</td>
        <td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:right;font-weight:600;">${f.share_pct.toFixed(2)}%</td>
      </tr>`
    )
    .join('');

  const trendHtml = buildMiniTrendChartHtml_(recent7);

  return `<!DOCTYPE html><html><body style="font-family:'Segoe UI','Microsoft JhengHei',sans-serif;background:#f5f7fa;padding:16px;color:#1f2937;">
    <div style="max-width:620px;margin:0 auto;background:#ffffff;border-radius:12px;padding:22px;border:1px solid #e5e7eb;">
      <h2 style="margin:0 0 4px 0;color:#111827;">⚡ 台電每日發電與碳排日報</h2>
      <div style="font-size:13px;color:#6b7280;margin-bottom:16px;">日期：${dateStr} ｜ 樣本數：${sampleCount} / 144 筆 ｜ IPCC 生命週期中位數</div>
      ${recordBanner}
      <table style="width:100%;border-collapse:separate;border-spacing:8px 0;margin:0 -8px 16px -8px;">
        <tr>
          <td style="background:#ecfdf5;border-radius:8px;padding:12px;width:33%;">
            <div style="font-size:12px;color:#065f46;">日均碳排強度</div>
            <div style="font-size:20px;font-weight:700;color:#047857;">${summary.avg_carbon_kg_per_kwh}</div>
            <div style="font-size:11px;color:#065f46;">kg CO₂e/kWh（${deltaCarbon}）</div>
          </td>
          <td style="background:#eff6ff;border-radius:8px;padding:12px;width:33%;">
            <div style="font-size:12px;color:#1e40af;">綠能占比</div>
            <div style="font-size:20px;font-weight:700;color:#1d4ed8;">${summary.renewable_pct}%</div>
            <div style="font-size:11px;color:#1e40af;">較前日 ${deltaRen}</div>
          </td>
          <td style="background:#fef3c7;border-radius:8px;padding:12px;width:33%;">
            <div style="font-size:12px;color:#92400e;">尖峰負載</div>
            <div style="font-size:20px;font-weight:700;color:#b45309;">${formatNum_(summary.peak_load_mw)} MW</div>
            <div style="font-size:11px;color:#92400e;">${summary.peak_time}（${deltaPeak}）</div>
          </td>
        </tr>
      </table>

      <div style="font-size:13px;background:#f9fafb;border-radius:8px;padding:10px 14px;margin-bottom:16px;">
        🌱 <b>最乾淨時段：</b>${summary.min_carbon_time}（${summary.min_carbon_kg_per_kwh} kg/kWh）　｜　
        🏭 <b>最高碳排：</b>${summary.max_carbon_time}（${summary.max_carbon_kg_per_kwh} kg/kWh）<br>
        💨 <b>風力最高：</b>${formatNum_(summary.max_wind_mw)} MW　｜　
        ☀️ <b>太陽能最高：</b>${formatNum_(summary.max_solar_mw)} MW　｜　
        📊 <b>估算全日電量：</b>${formatNum_(summary.total_energy_mwh)} MWh
      </div>

      ${trendHtml}

      <h3 style="font-size:14px;margin:18px 0 8px 0;color:#111827;">各能源別平均出力與占比</h3>
      <table style="width:100%;border-collapse:collapse;font-size:13px;">
        <thead>
          <tr style="background:#f3f4f6;">
            <th style="padding:6px 8px;text-align:left;">能源別</th>
            <th style="padding:6px 8px;text-align:right;">平均功率 (MW)</th>
            <th style="padding:6px 8px;text-align:right;">占比 (%)</th>
          </tr>
        </thead>
        <tbody>${fuelRows}</tbody>
      </table>

      <div style="margin-top:18px;font-size:12px;color:#6b7280;text-align:center;">
        <a href="${csvUrl}" style="color:#2563eb;text-decoration:none;margin:0 8px;">📄 當日 CSV</a> ｜
        <a href="${jsonUrl}" style="color:#2563eb;text-decoration:none;margin:0 8px;">🧾 當日 JSON</a> ｜
        <a href="${folderUrl}" style="color:#2563eb;text-decoration:none;margin:0 8px;">📁 Google Drive 資料夾</a>
      </div>
    </div>
  </body></html>`;
}

function buildWeeklyEmailHtml_(ctx) {
  const { startDate, endDate, recent7, avgCarbon, avgRenewable, avgLoad, maxPeakRow, minCarbonRow, maxRenRow, folderUrl } = ctx;
  const trendHtml = buildMiniTrendChartHtml_(recent7);

  return `<!DOCTYPE html><html><body style="font-family:'Segoe UI','Microsoft JhengHei',sans-serif;background:#f5f7fa;padding:16px;color:#1f2937;">
    <div style="max-width:620px;margin:0 auto;background:#ffffff;border-radius:12px;padding:22px;border:1px solid #e5e7eb;">
      <h2 style="margin:0 0 4px 0;">📊 台電每週電力與碳排週報</h2>
      <div style="font-size:13px;color:#6b7280;margin-bottom:16px;">區間：${startDate} ~ ${endDate}（共 ${recent7.length} 天）</div>

      <table style="width:100%;border-collapse:separate;border-spacing:8px 0;margin:0 -8px 16px -8px;">
        <tr>
          <td style="background:#ecfdf5;border-radius:8px;padding:12px;width:33%;">
            <div style="font-size:12px;color:#065f46;">週均碳排強度</div>
            <div style="font-size:20px;font-weight:700;color:#047857;">${avgCarbon}</div>
            <div style="font-size:11px;color:#065f46;">kg CO₂e/kWh</div>
          </td>
          <td style="background:#eff6ff;border-radius:8px;padding:12px;width:33%;">
            <div style="font-size:12px;color:#1e40af;">週均綠能占比</div>
            <div style="font-size:20px;font-weight:700;color:#1d4ed8;">${avgRenewable}%</div>
            <div style="font-size:11px;color:#1e40af;">風＋光＋水＋其他</div>
          </td>
          <td style="background:#fef3c7;border-radius:8px;padding:12px;width:33%;">
            <div style="font-size:12px;color:#92400e;">週均淨負載</div>
            <div style="font-size:20px;font-weight:700;color:#b45309;">${formatNum_(avgLoad)} MW</div>
            <div style="font-size:11px;color:#92400e;">估算均電量 ${formatNum_(avgLoad * 24)} MWh</div>
          </td>
        </tr>
      </table>

      <div style="font-size:13px;background:#f9fafb;border-radius:8px;padding:10px 14px;margin-bottom:16px;">
        🌱 <b>本週最乾淨：</b>${minCarbonRow ? `${minCarbonRow.date}（${minCarbonRow.avg_carbon_kg_per_kwh} kg/kWh）` : '-'}<br>
        💚 <b>本週最高綠能：</b>${maxRenRow ? `${maxRenRow.date}（${maxRenRow.renewable_pct}%）` : '-'}<br>
        ⚡ <b>本週最高尖峰：</b>${maxPeakRow ? `${maxPeakRow.date} ${maxPeakRow.peak_time}（${formatNum_(maxPeakRow.peak_load_mw)} MW）` : '-'}
      </div>

      ${trendHtml}

      <div style="margin-top:18px;font-size:12px;text-align:center;">
        <a href="${folderUrl}" style="color:#2563eb;text-decoration:none;">📁 前往 Google Drive 查看完整資料與 daily_summary.csv</a>
      </div>
    </div>
  </body></html>`;
}

function buildMiniTrendChartHtml_(recentRows) {
  if (!recentRows || recentRows.length === 0) return '';
  const maxCarbon = Math.max(0.6, ...recentRows.map((r) => numOr_(r.avg_carbon_kg_per_kwh, 0)));
  const maxRen = Math.max(30, ...recentRows.map((r) => numOr_(r.renewable_pct, 0)));

  const rowsHtml = recentRows
    .map((r) => {
      const c = numOr_(r.avg_carbon_kg_per_kwh, 0);
      const ren = numOr_(r.renewable_pct, 0);
      const cPct = Math.min(100, Math.round((c / maxCarbon) * 100));
      const rPct = Math.min(100, Math.round((ren / maxRen) * 100));
      const shortDate = String(r.date).slice(5);
      return `<tr>
        <td style="padding:3px 6px;font-size:12px;color:#4b5563;white-space:nowrap;">${shortDate}</td>
        <td style="padding:3px 6px;width:44%;">
          <div style="background:#f3f4f6;border-radius:4px;height:12px;overflow:hidden;">
            <div style="background:#059669;height:12px;width:${cPct}%;"></div>
          </div>
        </td>
        <td style="padding:3px 6px;font-size:11px;color:#065f46;white-space:nowrap;">${c ? c.toFixed(3) : '-'}</td>
        <td style="padding:3px 6px;width:36%;">
          <div style="background:#f3f4f6;border-radius:4px;height:12px;overflow:hidden;">
            <div style="background:#2563eb;height:12px;width:${rPct}%;"></div>
          </div>
        </td>
        <td style="padding:3px 6px;font-size:11px;color:#1e40af;white-space:nowrap;">${ren ? ren.toFixed(1) + '%' : '-'}</td>
      </tr>`;
    })
    .join('');

  return `<h3 style="font-size:14px;margin:16px 0 6px 0;color:#111827;">近 ${recentRows.length} 日趨勢（碳排 kg/kWh vs. 綠能占比）</h3>
    <table style="width:100%;border-collapse:collapse;">${rowsHtml}</table>`;
}

function getRecipient_() {
  return CONFIG.REPORT_EMAIL || Session.getEffectiveUser().getEmail();
}

function avgOf_(rows, field) {
  const vals = rows.map((r) => numOr_(r[field], NaN)).filter((v) => !isNaN(v));
  if (vals.length === 0) return 0;
  return round2_(vals.reduce((a, b) => a + b, 0) / vals.length);
}

function maxBy_(rows, field) {
  const valid = rows.filter((r) => !isNaN(numOr_(r[field], NaN)));
  if (valid.length === 0) return null;
  return valid.reduce((best, cur) => (numOr_(cur[field], -Infinity) > numOr_(best[field], -Infinity) ? cur : best));
}

function minBy_(rows, field) {
  const valid = rows.filter((r) => numOr_(r[field], 0) > 0);
  if (valid.length === 0) return null;
  return valid.reduce((best, cur) => (numOr_(cur[field], Infinity) < numOr_(best[field], Infinity) ? cur : best));
}

function numOr_(val, fallback) {
  const n = Number(val);
  return val === '' || val === undefined || val === null || isNaN(n) ? fallback : n;
}

function formatDelta_(diff, unit, lowerIsBetter) {
  const sign = diff > 0 ? '+' : '';
  const rounded = unit.includes('kg') ? round3_(diff) : round2_(diff);
  const arrow = diff === 0 ? '持平' : `${sign}${rounded}${unit}`;
  return arrow;
}

function formatNum_(n) {
  const v = Number(n);
  if (isNaN(v)) return String(n);
  return v.toLocaleString('en-US', { maximumFractionDigits: 1 });
}

function normalizeFuelType_(rawType) {
  const cleaned = String(rawType || '').replace(/<[^>]*>/g, '').trim();
  if (!cleaned) return '';
  if (cleaned.startsWith('儲能負載')) return '儲能負載';
  return cleaned;
}

function buildCsvFromRecords_(records, columns) {
  const lines = [columns.map(csvEscape_).join(',')];
  records.forEach((rec) => {
    lines.push(columns.map((c) => csvEscape_(rec[c])).join(','));
  });
  return lines.join('\r\n') + '\r\n';
}

function getOrCreateFolder_(parentFolder, name) {
  const iter = parentFolder.getFoldersByName(name);
  return iter.hasNext() ? iter.next() : parentFolder.createFolder(name);
}

function findFolderByName_(parentFolder, name) {
  const iter = parentFolder.getFoldersByName(name);
  return iter.hasNext() ? iter.next() : null;
}

function findFileByName_(folder, name) {
  const iter = folder.getFilesByName(name);
  return iter.hasNext() ? iter.next() : null;
}

function upsertTextFile_(folder, name, content, mimeType) {
  const existing = findFileByName_(folder, name);
  if (existing) {
    existing.setContent(content);
    return existing;
  }
  return folder.createFile(name, content, mimeType);
}

function round2_(n) {
  return Math.round(n * 100) / 100;
}

function round3_(n) {
  return Math.round(n * 1000) / 1000;
}

function csvEscape_(value) {
  const s = value === null || value === undefined ? '' : String(value);
  if (/[",\r\n]/.test(s)) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

/* ============================================================================
 * Web App 互動式儀表板（純唯讀，支援深／淺色切換、單日/跨日/多日疊圖）
 * 部署方式：右上角「部署 → 新增部署作業 → 網頁應用程式」
 *   - 執行身分：我
 *   - 誰可以存取：只有我自己（日後想分享可改為「任何人」）
 * ============================================================================ */

function doGet() {
  return HtmlService.createHtmlOutputFromFile('Dashboard')
    .setTitle('台電發電與碳排互動儀表板')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.DEFAULT)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

function apiGetDashboardMeta() {
  const rootFolder = getOrCreateFolder_(DriveApp.getRootFolder(), CONFIG.ROOT_FOLDER_NAME);
  const summaryRows = readSummaryRows_(rootFolder);
  const dateSet = new Set(summaryRows.map((r) => r.date));

  const monthIter = rootFolder.getFolders();
  while (monthIter.hasNext()) {
    const mf = monthIter.next();
    if (!/^\d{4}-\d{2}$/.test(mf.getName())) continue;
    const fIter = mf.getFiles();
    while (fIter.hasNext()) {
      const name = fIter.next().getName();
      const m = name.match(/^(\d{4}-\d{2}-\d{2})\.json$/);
      if (m) dateSet.add(m[1]);
    }
  }

  const dates = Array.from(dateSet).sort().reverse();
  const records = {
    minCarbon: minBy_(summaryRows, 'avg_carbon_kg_per_kwh'),
    maxRenewable: maxBy_(summaryRows, 'renewable_pct'),
    maxWind: maxBy_(summaryRows, 'max_wind_mw'),
    maxSolar: maxBy_(summaryRows, 'max_solar_mw'),
    maxPeak: maxBy_(summaryRows, 'peak_load_mw'),
  };

  return {
    dates,
    summaryRows,
    records,
    folderUrl: rootFolder.getUrl(),
  };
}

function apiGetDayData(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))) {
    throw new Error('無效的日期格式');
  }
  const monthStr = dateStr.slice(0, 7);
  const rootFolder = getOrCreateFolder_(DriveApp.getRootFolder(), CONFIG.ROOT_FOLDER_NAME);
  const monthFolder = findFolderByName_(rootFolder, monthStr);
  if (!monthFolder) return null;

  const jsonFile = findFileByName_(monthFolder, `${dateStr}.json`);
  if (!jsonFile) return null;

  const data = JSON.parse(jsonFile.getBlob().getDataAsString('UTF-8'));
  const records = (data.records || []).map((rec) => ({
    ...rec,
    '碳排強度_kg_kWh': rec['碳排強度_kg_kWh'] !== undefined ? Number(rec['碳排強度_kg_kWh']) : calcCarbonIntensity_(rec),
  }));
  const columns = data.columns || [];
  if (!columns.includes('碳排強度_kg_kWh')) columns.push('碳排強度_kg_kWh');

  const summary = data.summary && data.summary.avg_carbon_kg_per_kwh !== undefined
    ? data.summary
    : computeSummary_(records, columns);

  const csvFile = findFileByName_(monthFolder, `${dateStr}.csv`);
  return {
    date: dateStr,
    sample_count: records.length,
    latest_data_time: data.latest_data_time || (records.length ? records[records.length - 1]['時間'] : ''),
    columns,
    summary,
    records,
    csvUrl: csvFile ? csvFile.getUrl() : '',
    jsonUrl: jsonFile.getUrl(),
  };
}

function apiGetMultiDayData(dateList) {
  const unique = Array.from(new Set((dateList || []).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))).slice(0, 7);
  const result = {};
  unique.forEach((d) => {
    const day = apiGetDayData(d);
    if (day) result[d] = day;
  });
  return result;
}

/* ============================================================================
 * 歷史（台電自有機組 d006010）唯讀 API — 與全系統口徑完全分開
 * 資料夾：台電發電比例追蹤 / 歷史_台電自有機組
 * ============================================================================ */

const LEGACY_FOLDER_NAME = '歷史_台電自有機組';

function apiGetLegacyMeta() {
  const rootFolder = getOrCreateFolder_(DriveApp.getRootFolder(), CONFIG.ROOT_FOLDER_NAME);
  const legacyFolder = findFolderByName_(rootFolder, LEGACY_FOLDER_NAME);
  if (!legacyFolder) return { exists: false, dates: [], summaryRows: [], folderUrl: '' };

  const summaryRows = readSummaryRows_(legacyFolder);
  const dateSet = new Set(summaryRows.map((r) => r.date));
  const mfIter = legacyFolder.getFolders();
  while (mfIter.hasNext()) {
    const mf = mfIter.next();
    if (!/^\d{4}-\d{2}$/.test(mf.getName())) continue;
    const fIter = mf.getFiles();
    while (fIter.hasNext()) {
      const m = fIter.next().getName().match(/^(\d{4}-\d{2}-\d{2})\.json$/);
      if (m) dateSet.add(m[1]);
    }
  }
  return {
    exists: true,
    dates: Array.from(dateSet).sort().reverse(),
    summaryRows,
    folderUrl: legacyFolder.getUrl(),
  };
}

function apiGetLegacyDay(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))) throw new Error('無效日期');
  const rootFolder = getOrCreateFolder_(DriveApp.getRootFolder(), CONFIG.ROOT_FOLDER_NAME);
  const legacyFolder = findFolderByName_(rootFolder, LEGACY_FOLDER_NAME);
  if (!legacyFolder) return null;
  const mf = findFolderByName_(legacyFolder, dateStr.slice(0, 7));
  if (!mf) return null;
  const jf = findFileByName_(mf, `${dateStr}.json`);
  if (!jf) return null;
  const data = JSON.parse(jf.getBlob().getDataAsString('UTF-8'));
  return {
    date: dateStr,
    sample_count: data.sample_count || (data.records || []).length,
    columns: data.columns || [],
    summary: data.summary || {},
    records: data.records || [],
    jsonUrl: jf.getUrl(),
  };
}

/* ============================================================================
 * 同步靜態 JSON 到 GitHub Pages（流量無上限、不消耗 Apps Script 讀取配額）
 * 請至 Apps Script「專案設定 → 指令碼屬性」新增：
 *   - GITHUB_TOKEN : 具 Contents read/write 權限之 Fine-grained Token
 *   - GITHUB_REPO  : 例 TRWAG14159265/taipower-tracker
 * ============================================================================ */

function syncToGitHub() {
  const props = PropertiesService.getScriptProperties();
  const token = props.getProperty('GITHUB_TOKEN');
  const repo = props.getProperty('GITHUB_REPO');
  if (!token || !repo) {
    throw new Error('請先於指令碼屬性設定 GITHUB_TOKEN 與 GITHUB_REPO');
  }

  const meta = apiGetDashboardMeta();
  const cleanMeta = {
    dates: meta.dates,
    summaryRows: meta.summaryRows,
    records: meta.records,
  };
  githubUpsertFile_(repo, token, 'docs/data/meta.json', JSON.stringify(cleanMeta), 'chore: update taipower meta.json');

  // 取得 GitHub 上已存在的 docs/data/days/ 檔名，自動補齊缺漏的歷史日期並更新最新 2 天
  const existingDays = githubListDirFiles_(repo, token, 'docs/data/days');
  const datesToSync = meta.dates.filter((d, idx) => idx < 2 || !existingDays.has(`${d}.json`));
  let syncedCount = 0;
  datesToSync.forEach((dateStr) => {
    const day = apiGetDayData(dateStr);
    if (day) {
      delete day.csvUrl;
      delete day.jsonUrl;
      githubUpsertFile_(repo, token, `docs/data/days/${dateStr}.json`, JSON.stringify(day), `chore: update ${dateStr}.json`);
      syncedCount++;
    }
  });
  Logger.log('[GitHub Sync] 已同步 meta.json 與 %s 天單日資料（%s）至 %s', syncedCount, datesToSync.join(', '), repo);
}

function githubListDirFiles_(repo, token, dirPath) {
  const apiUrl = `https://api.github.com/repos/${repo}/contents/${dirPath}`;
  const resp = UrlFetchApp.fetch(apiUrl, {
    method: 'get',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'taipower-tracker-gas',
    },
    muteHttpExceptions: true,
  });
  const set = new Set();
  if (resp.getResponseCode() === 200) {
    const items = JSON.parse(resp.getContentText());
    if (Array.isArray(items)) {
      items.forEach((it) => { if (it && it.name) set.add(it.name); });
    }
  }
  return set;
}

function githubUpsertFile_(repo, token, path, textContent, message) {
  const apiUrl = `https://api.github.com/repos/${repo}/contents/${path}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'taipower-tracker-gas',
  };

  let sha = null;
  const getResp = UrlFetchApp.fetch(apiUrl, { method: 'get', headers, muteHttpExceptions: true });
  if (getResp.getResponseCode() === 200) {
    sha = JSON.parse(getResp.getContentText()).sha;
  }

  const body = {
    message,
    content: Utilities.base64Encode(Utilities.newBlob(textContent, 'application/json').getBytes()),
  };
  if (sha) body.sha = sha;

  const putResp = UrlFetchApp.fetch(apiUrl, {
    method: 'put',
    headers,
    contentType: 'application/json',
    payload: JSON.stringify(body),
    muteHttpExceptions: true,
  });
  const code = putResp.getResponseCode();
  if (code !== 200 && code !== 201) {
    throw new Error(`GitHub PUT ${path} 失敗（HTTP ${code}）：${putResp.getContentText().slice(0, 200)}`);
  }
}


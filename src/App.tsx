import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { Header } from './components/Header.tsx';
import { SubHeader } from './components/SubHeader.tsx';
import { WOUP3Card } from './components/WOUP3Card.tsx';
import { ULPStatsCard } from './components/ULPStatsCard.tsx';
import { POUP3Card } from './components/POUP3Card.tsx';
import { ULPPOStatsCard } from './components/ULPPOStatsCard.tsx';
import { PerformanceTable } from './components/PerformanceTable.tsx';
import { ULPPerformanceTable } from './components/ULPPerformanceTable.tsx';
import { ReguPerformanceTable } from './components/ReguPerformanceTable.tsx';
import { DetailModal } from './components/DetailModal.tsx';
import { OverSLAPage } from './components/OverSLAPage.tsx';
import { RatingPage } from './components/RatingPage.tsx';
import { AnomaliPage } from './components/AnomaliPage.tsx';
import { YantekOptimitationPage } from './components/YantekOptimitationPage.tsx';
import { AdminPage } from './components/AdminPage.tsx';
import { GoogleSheetsService } from './services/googleSheetsService.ts';
import { DashboardData } from './types';
import { motion, AnimatePresence } from 'motion/react';

const formatDateForQuery = (date: Date) => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

const cleanUlpKey = (ulp: any) => {
  const str = String(ulp || "").toUpperCase()
    .replace(/^POSKO ULP\s+/i, "")
    .replace(/^ULP\s+/i, "")
    .replace(/^POSKO\s+/i, "")
    .replace(/[^A-Z0-9]/g, "")
    .trim();
  if (str.includes("PADANG") && str.includes("PANJANG")) return "PADANGPANJANG";
  if (str.includes("KOTO") && str.includes("TUO")) return "KOTOTUO";
  return str;
};

const cleanOfficerNameKey = (name: any) => {
  return String(name || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
};

const checkCctvVal = (val: any) => {
  const s = String(val || "").toUpperCase();
  if (!s || s === "-" || s.includes("TIDAK")) return false;
  return s.includes("CCTV") || s.includes("PAKAI") || s.includes("YA") || s.includes("VIDEO") || s.includes("FOTO") || s.includes("ADA");
};

const EMPTY_SUMMARY_PLACEHOLDER = {
  totalWo: 0,
  latestWoDate: '-',
  totalCctv: 0,
  latestCctvDate: '-',
  totalPo: 0,
  latestPoDate: '-',
  totalAnomali: 0,
  latestAnomaliDate: '-',
};

export default function App() {
  const [data, setData] = useState<DashboardData | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [selectedUlp, setSelectedUlp] = useState("");
  const [startDate, setStartDate] = useState(() => {
    const now = new Date();
    return formatDateForQuery(new Date(now.getFullYear(), now.getMonth(), 1));
  });
  const [endDate, setEndDate] = useState(() => formatDateForQuery(new Date()));
  const [activeTab, setActiveTab] = useState<'CCTV' | 'ANOMALI' | 'OVER_SLA' | 'RATING' | 'YANTEK_OPTIMITATION' | 'ADMIN'>('CCTV');
  const [selectedMonth, setSelectedMonth] = useState(() => {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    return `${year}-${month}`;
  });
  const dataRef = useRef<DashboardData | null>(null);
  dataRef.current = data;

  const handleMonthChange = useCallback((monthStr: string) => {
    setSelectedMonth(monthStr);
    if (monthStr) {
      const [year, month] = monthStr.split('-');
      const y = parseInt(year, 10);
      const m = parseInt(month, 10);
      if (!isNaN(y) && !isNaN(m)) {
        const firstDay = `${year}-${month}-01`;
        const lastDayObj = new Date(y, m, 0);
        const lastDayDate = String(lastDayObj.getDate()).padStart(2, '0');
        const lastDay = `${year}-${month}-${lastDayDate}`;
        setStartDate(firstDay);
        setEndDate(lastDay);
      }
    }
  }, []);
  
  // Clear filter when changing tabs since the filter source (ULP vs Posko) changes
  useEffect(() => {
    setSelectedUlp("");
    if (activeTab === 'YANTEK_OPTIMITATION') {
      handleMonthChange(selectedMonth);
    }
  }, [activeTab]);

  // Memoized filter logic
  const filteredData = useMemo(() => {
    if (!data) return null;

    const targetUlpClean = selectedUlp ? cleanUlpKey(selectedUlp) : "";

    // 1. Filter distinct rows
    const filteredDistinctWoRows = selectedUlp
      ? data.distinctWoRows.filter(row => cleanUlpKey(row[data.woIndices.ulp]) === targetUlpClean)
      : data.distinctWoRows;

    const filteredDistinctPoRows = selectedUlp
      ? data.distinctPoRows.filter(row => cleanUlpKey(row[data.poIndices.ulp]) === targetUlpClean)
      : data.distinctPoRows;

    // 2. Filter raw rows
    const filteredRawWoRows = selectedUlp
      ? data.rawWoRows.filter(row => cleanUlpKey(row[data.woIndices.ulp]) === targetUlpClean)
      : data.rawWoRows;

    const filteredRawPoRows = selectedUlp
      ? data.rawPoRows.filter(row => cleanUlpKey(row[data.poIndices.ulp]) === targetUlpClean)
      : data.rawPoRows;

    const filteredAllWoRows = selectedUlp
      ? (data.allWoRows || data.rawWoRows).filter(row => cleanUlpKey(row[data.woIndices.ulp]) === targetUlpClean)
      : (data.allWoRows || data.rawWoRows);

    const filteredAllPoRows = selectedUlp
      ? (data.allPoRows || data.rawPoRows).filter(row => cleanUlpKey(row[data.poIndices.ulp]) === targetUlpClean)
      : (data.allPoRows || data.rawPoRows);

    const filteredDistinctAllWoRows = selectedUlp
      ? (data.distinctAllWoRows || data.distinctWoRows).filter(row => cleanUlpKey(row[data.woIndices.ulp]) === targetUlpClean)
      : (data.distinctAllWoRows || data.distinctWoRows);

    const filteredDistinctAllPoRows = selectedUlp
      ? (data.distinctAllPoRows || data.distinctPoRows).filter(row => cleanUlpKey(row[data.poIndices.ulp]) === targetUlpClean)
      : (data.distinctAllPoRows || data.distinctPoRows);

    // 3. Filter CCTV Usage
    const filteredCctvUsage = selectedUlp
      ? data.cctvUsage.filter(u => cleanUlpKey(u.ulp) === targetUlpClean)
      : data.cctvUsage;

    // 4. Recalculate overSla data in a single pass when ULP filter is active
    let filteredOverSla = data.overSla;
    if (selectedUlp) {
      const len = filteredDistinctWoRows.length;
      const rctVals = new Float64Array(len);
      let highestRpt = 0;
      let highestRct = 0;
      let countRptOver30 = 0;
      let countRptOver45 = 0;
      let sumRpt = 0;
      let sumRct = 0;
      const woOverSlaRptList: any[][] = [];
      const shiftsCounts: { [shift: string]: number } = { "SHIFT 1": 0, "SHIFT 2": 0, "SHIFT 3": 0 };
      const rptOvershootByOfficer: { [name: string]: number } = {};
      const ulpOverSlaCount: { [ulp: string]: number } = {};

      for (let i = 0; i < len; i++) {
        const row = filteredDistinctWoRows[i];
        const rpt = parseFloat(String(row[data.woIndices.rpt]).replace(",", ".")) || 0;
        const rct = parseFloat(String(row[data.woIndices.rct]).replace(",", ".")) || 0;
        rctVals[i] = rct;

        if (rpt > highestRpt) highestRpt = rpt;
        if (rct > highestRct) highestRct = rct;
        sumRpt += rpt;
        sumRct += rct;

        if (rpt >= 30) {
          countRptOver30++;
          if (rpt >= 45) countRptOver45++;
          const name = String(row[data.woIndices.name] || "").trim();
          woOverSlaRptList.push([
            row[data.woIndices.noLaporan] || row[0] || "",
            row[data.woIndices.tglLapor] || "",
            row[data.woIndices.name] || "",
            row[data.woIndices.rpt] || "",
            row[data.woIndices.rct] || ""
          ]);
          if (name) {
            rptOvershootByOfficer[name] = (rptOvershootByOfficer[name] || 0) + 1;
          }
          const u = cleanUlpKey(row[data.woIndices.ulp]);
          ulpOverSlaCount[u] = (ulpOverSlaCount[u] || 0) + 1;
        }

        let shift = String(row[data.woIndices.shift] || "").trim().toUpperCase();
        if (shift === "PAGI") shift = "SHIFT 1";
        else if (shift === "SORE") shift = "SHIFT 2";
        else if (shift === "MALAM") shift = "SHIFT 3";
        if (shift in shiftsCounts) {
          shiftsCounts[shift]++;
        }
      }

      const avgRpt = len > 0 ? parseFloat((sumRpt / len).toFixed(1)) : 0;
      const avgRct = len > 0 ? parseFloat((sumRct / len).toFixed(1)) : 0;

      const shiftDistribution = Object.keys(shiftsCounts).map(name => ({
        name,
        value: shiftsCounts[name]
      }));

      const rctSlaThreshold = highestRct >= 120 ? 120 : (highestRct >= 60 ? 60 : 30);
      const rctOvershootByOfficer: { [name: string]: number } = {};
      for (let i = 0; i < len; i++) {
        if (rctVals[i] >= rctSlaThreshold) {
          const name = String(filteredDistinctWoRows[i][data.woIndices.name] || "").trim();
          if (name) {
            rctOvershootByOfficer[name] = (rctOvershootByOfficer[name] || 0) + 1;
          }
        }
      }

      const officerOverSlaRpt = Object.keys(rptOvershootByOfficer).map(name => ({
        name,
        count: rptOvershootByOfficer[name]
      })).sort((a,b) => b.count - a.count).slice(0, 5);

      const officerOverSlaRct = Object.keys(rctOvershootByOfficer).map(name => ({
        name,
        count: rctOvershootByOfficer[name]
      })).sort((a,b) => b.count - a.count).slice(0, 5);

      const overSlaUlpDistribution = Object.keys(ulpOverSlaCount).map(name => ({
        name,
        value: ulpOverSlaCount[name]
      }));

      filteredOverSla = {
        totalGangguan: len,
        highestRpt,
        highestRct,
        countRptOver30,
        countRptOver45,
        avgRpt,
        avgRct,
        woOverSlaRptList,
        shiftDistribution,
        officerOverSlaRpt,
        officerOverSlaRct,
        ulpDistribution: overSlaUlpDistribution
      };
    }

    const filteredSummary = selectedUlp
      ? {
          ...data.summary,
          distinctTotalWo: filteredDistinctAllWoRows.length,
          distinctTotalWoCctv: filteredDistinctAllWoRows.filter(r => checkCctvVal(r[data.woIndices.cctv])).length,
          distinctTotalPo: filteredDistinctAllPoRows.length,
          distinctTotalPoCctv: filteredDistinctAllPoRows.filter(r => checkCctvVal(r[data.poIndices.cctv])).length
        }
      : data.summary;

    return {
      ...data,
      distinctWoRows: filteredDistinctWoRows,
      distinctPoRows: filteredDistinctPoRows,
      distinctAllWoRows: filteredDistinctAllWoRows,
      distinctAllPoRows: filteredDistinctAllPoRows,
      rawWoRows: filteredRawWoRows,
      rawPoRows: filteredRawPoRows,
      allWoRows: filteredAllWoRows,
      allPoRows: filteredAllPoRows,
      cctvUsage: filteredCctvUsage,
      overSla: filteredOverSla,
      ulpPerformance: (selectedUlp 
        ? data.ulpPerformance.filter(u => cleanUlpKey(u.ulp) === targetUlpClean)
        : [...data.ulpPerformance]
      ).sort((a, b) => {
        const avgA = (parseFloat(a.persenWo) || 0) + (parseFloat(a.persenPo) || 0);
        const avgB = (parseFloat(b.persenWo) || 0) + (parseFloat(b.persenPo) || 0);
        return avgB - avgA;
      }),
      officerPerformance: (selectedUlp
        ? data.officerPerformance.filter(o => cleanUlpKey(o.ulp) === targetUlpClean)
        : [...data.officerPerformance]
      ).sort((a, b) => {
        const avgA = (parseFloat(a.persenWo) || 0) + (parseFloat(a.persenPo) || 0);
        const avgB = (parseFloat(b.persenWo) || 0) + (parseFloat(b.persenPo) || 0);
        return avgB - avgA;
      }),
      reguPerformance: (selectedUlp
        ? (data.reguPerformance || []).filter(r => cleanUlpKey(r.ulp) === targetUlpClean)
        : [...(data.reguPerformance || [])]
      ).sort((a, b) => {
        const avgA = (parseFloat(a.persenWo) || 0) + (parseFloat(a.persenPo) || 0);
        const avgB = (parseFloat(b.persenWo) || 0) + (parseFloat(b.persenPo) || 0);
        return avgB - avgA;
      }),
      summary: filteredSummary,
      rating: {
        ...data.rating,
        officerRatings: selectedUlp
          ? data.rating.officerRatings.filter(o => cleanUlpKey(o.ulp) === targetUlpClean)
          : data.rating.officerRatings,
        ulpRatings: selectedUlp
          ? data.rating.ulpRatings.filter(u => cleanUlpKey(u.namaUlp) === targetUlpClean)
          : data.rating.ulpRatings,
        kpRatings: selectedUlp
          ? data.rating.kpRatings.filter(k => cleanUlpKey(k.ulp) === targetUlpClean)
          : data.rating.kpRatings
      }
    };
  }, [data, selectedUlp]);

  // Modal State
  const [modalOpen, setModalOpen] = useState(false);
  const [modalTitle, setModalTitle] = useState("");
  const [modalHeaders, setModalHeaders] = useState<string[]>([]);
  const [modalRows, setModalRows] = useState<any[][]>([]);

  // Memoized Filter list
  const filterList = useMemo(() => {
    if (!data) return [];
    return data.allUlps || [];
  }, [data]);

  // Memoized officer -> ULP & Regu maps (built once per dataset, not per click)
  const { officerToCleanUlpMap, officerToReguMap } = useMemo(() => {
    const ulpMap = new Map<string, string>();
    const reguMap = new Map<string, string>();
    if (data?.officerPerformance) {
      data.officerPerformance.forEach(op => {
        const k = cleanOfficerNameKey(op.name);
        ulpMap.set(k, cleanUlpKey(op.ulp));
        reguMap.set(k, String(op.regu || "-").trim().toUpperCase());
      });
    }
    return { officerToCleanUlpMap: ulpMap, officerToReguMap: reguMap };
  }, [data?.officerPerformance]);

  const handleDetailClick = useCallback((type: 'WO' | 'PO', identifier: string, isUlp: boolean, isCctv: boolean, isRegu = false) => {
    const baseData = dataRef.current;
    if (!baseData) return;

    const headers = type === 'WO' ? baseData.woHeaders : baseData.poHeaders;
    const isUp3Card = identifier === "UP3" || identifier === "ALL";
    const activeData = filteredData || baseData;
    const rawRows = type === 'WO' 
      ? ((isUp3Card || isUlp) ? (activeData.distinctAllWoRows || activeData.distinctWoRows) : (activeData.allWoRows || activeData.rawWoRows)) 
      : ((isUp3Card || isUlp) ? (activeData.distinctAllPoRows || activeData.distinctPoRows) : (activeData.allPoRows || activeData.rawPoRows));
    const indices = type === 'WO' ? baseData.woIndices : baseData.poIndices;

    let filteredRows = rawRows;

    if (isRegu) {
      const targetRegu = String(identifier || "").trim().toUpperCase();
      const targetReguCompact = targetRegu.replace(/[^A-Z0-9]/g, "");
      const idIdx = type === 'WO' ? (baseData.woIndices.noLaporan ?? 13) : (baseData.poIndices.noTugas ?? 4);
      const reguFallbackIdx = type === 'WO' ? (baseData.woIndices.regu ?? 9) : (baseData.poIndices.regu ?? 8);

      const matchingRaw = rawRows.filter(row => {
        let rowRegu = "";
        if (reguFallbackIdx !== -1 && reguFallbackIdx < row.length) {
          const rawVal = String(row[reguFallbackIdx] || "").trim().toUpperCase();
          if (rawVal && rawVal !== "-") {
            rowRegu = rawVal;
          }
        }
        if (!rowRegu) {
          const officerKey = indices.name !== -1 && indices.name < row.length ? cleanOfficerNameKey(row[indices.name]) : "";
          rowRegu = (officerKey && officerToReguMap.get(officerKey)) || "";
        }
        if (!rowRegu || rowRegu === "-") return false;
        return rowRegu === targetRegu || rowRegu.replace(/[^A-Z0-9]/g, "") === targetReguCompact;
      });

      const jobMap = new Map<string, any[]>();
      matchingRaw.forEach((row, idx) => {
        const jobId = String(row[idIdx] || "").trim();
        const key = jobId ? jobId.toUpperCase() : `EMPTY_${idx}`;
        if (!jobMap.has(key)) jobMap.set(key, []);
        jobMap.get(key)!.push(row);
      });

      const distinctReguRows: any[][] = [];
      jobMap.forEach(rows => {
        const hasCctv = rows.some(r => indices.cctv !== -1 && checkCctvVal(r[indices.cctv]));
        const rep = [...rows[0]];
        if (indices.cctv !== -1) {
          rep[indices.cctv] = hasCctv ? (type === 'WO' ? "CCTV YA" : "YA") : "TIDAK";
        }
        if (!isCctv || hasCctv) {
          distinctReguRows.push(rep);
        }
      });

      filteredRows = distinctReguRows;
      setModalTitle(`DETAIL DATA ${type}${isCctv ? ' (CCTV)' : ''} - REGU: ${identifier}`);
    } else {
      if (isCctv) {
        filteredRows = filteredRows.filter(row => {
          if (indices.cctv === -1 || indices.cctv >= row.length) return false;
          return checkCctvVal(row[indices.cctv]);
        });
      }

      if (identifier === "UP3" || identifier === "ALL") {
        setModalTitle(`DETAIL DATA ${type}${isCctv ? ' (CCTV)' : ''} - UP3 BUKITTINGGI`);
      } else if (isUlp) {
        const targetUlpClean = cleanUlpKey(identifier);
        filteredRows = filteredRows.filter(row => {
          let rowUlp = "";
          if (indices.ulp !== -1 && indices.ulp < row.length && row[indices.ulp]) {
            rowUlp = cleanUlpKey(row[indices.ulp]);
          } else if (indices.name !== -1 && indices.name < row.length && row[indices.name]) {
            const rowNameClean = cleanOfficerNameKey(row[indices.name]);
            rowUlp = officerToCleanUlpMap.get(rowNameClean) || "";
          }
          return rowUlp === targetUlpClean;
        });
        setModalTitle(`DETAIL DATA ${type}${isCctv ? ' (CCTV)' : ''} - ULP: ${identifier}`);
      } else {
        const targetNameClean = cleanOfficerNameKey(identifier);
        filteredRows = filteredRows.filter(row => {
          if (indices.name === -1 || indices.name >= row.length) return false;
          const rowNameClean = cleanOfficerNameKey(row[indices.name]);
          return rowNameClean === targetNameClean;
        });
        setModalTitle(`DETAIL DATA ${type}${isCctv ? ' (CCTV)' : ''} - PETUGAS: ${identifier}`);
      }
    }

    setModalHeaders(headers);
    setModalRows(filteredRows);
    setModalOpen(true);
  }, [filteredData, officerToCleanUlpMap, officerToReguMap]);

  const handleOverSLADetailClick = useCallback((criteria: string, value?: string) => {
    const baseData = dataRef.current;
    if (!baseData) return;

    const headers = baseData.woHeaders;
    const rawRows = baseData.rawWoRows;
    const indices = baseData.woIndices;

    let filteredRows = rawRows;
    let title = "DETAIL DATA OVER SLA";

    const getRptValue = (row: any[]) => {
      if (indices.rpt !== -1 && row[indices.rpt]) {
        return parseFloat(String(row[indices.rpt]).replace(",", "."));
      }
      return -1;
    };

    const getRctValue = (row: any[]) => {
      if (indices.rct !== -1 && row[indices.rct]) {
        return parseFloat(String(row[indices.rct]).replace(",", "."));
      }
      return -1;
    };

    switch (criteria) {
      case 'ALL':
        title = "DETAIL SELURUH DATA GANGGUAN";
        break;
      case 'RPT_OVER_30':
        filteredRows = rawRows.filter(row => getRptValue(row) >= 30);
        title = "DETAIL WO RPT > 30 MENIT";
        break;
      case 'RPT_OVER_45':
        filteredRows = rawRows.filter(row => getRptValue(row) >= 45);
        title = "DETAIL WO RPT > 45 MENIT";
        break;
      case 'HIGHEST_RPT': {
        const maxRpt = rawRows.reduce((max, row) => {
          const v = getRptValue(row);
          return v > max ? v : max;
        }, 0);
        filteredRows = rawRows.filter(row => getRptValue(row) === maxRpt);
        title = "DETAIL DURASI RPT TERTINGGI";
        break;
      }
      case 'HIGHEST_RCT': {
        const maxRct = rawRows.reduce((max, row) => {
          const v = getRctValue(row);
          return v > max ? v : max;
        }, 0);
        filteredRows = rawRows.filter(row => getRctValue(row) === maxRct);
        title = "DETAIL DURASI RCT TERTINGGI";
        break;
      }
      case 'AVG_RPT':
        filteredRows = rawRows.filter(row => getRptValue(row) >= 0);
        title = "DETAIL DATA RATA-RATA RPT";
        break;
      case 'AVG_RCT':
        filteredRows = rawRows.filter(row => getRctValue(row) >= 0);
        title = "DETAIL DATA RATA-RATA RCT";
        break;
      case 'ULP':
        if (value) {
          const targetUlp = value.toUpperCase().trim();
          filteredRows = rawRows.filter(row => {
            let rowUlp = "";
            if (indices.ulp !== -1 && row[indices.ulp]) {
              rowUlp = String(row[indices.ulp]).toUpperCase().replace(/^POSKO ULP\s+/i, '').replace(/^ULP\s+/i, '').trim();
            }
            return rowUlp === targetUlp || String(row[indices.name] || '').toUpperCase().includes(targetUlp);
          });
          title = `DETAIL DATA WO - ULP: ${value}`;
        }
        break;
    }

    setModalHeaders(headers);
    setModalRows(filteredRows);
    setModalOpen(true);
  }, []);

  const loadData = useCallback(async (showLoading = false, forceRefresh = false) => {
    let activeSnapshot: DashboardData | null = dataRef.current;

    // 1. Instant in-memory date re-compile when sheets are already cached
    if (!forceRefresh) {
      const memCached = GoogleSheetsService.getCachedDataSync(startDate, endDate, "");
      if (memCached) {
        activeSnapshot = memCached;
        setData(memCached);
        setError(null);
      } else if (!activeSnapshot) {
        // 2. Hydrate from browser IndexedDB for near-instant repeat visits
        const hadIdb = await GoogleSheetsService.hydrateFromIndexedDb();
        if (hadIdb) {
          const idbCached = GoogleSheetsService.getCachedDataSync(startDate, endDate, "");
          if (idbCached) {
            activeSnapshot = idbCached;
            setData(idbCached);
            setError(null);
          }
        }
      }
    }

    if (showLoading || forceRefresh || !activeSnapshot) {
      setIsRefreshing(true);
    }

    try {
      const result = await GoogleSheetsService.fetchData(startDate, endDate, "", { forceRefresh });
      const latestSyncErr = GoogleSheetsService.getLastSyncError();
      setSyncError(latestSyncErr);
      setData(result);
      setError(null);
    } catch (err: any) {
      console.error("Failed to fetch data:", err?.stack || err);
      const errMsg = err?.message || "Gagal menghubungkan ke Google Sheets.";
      if (activeSnapshot) {
        // Keep last successfully loaded data and only flag sync failure
        setSyncError(errMsg);
      } else {
        setError("Gagal menghubungkan ke Google Sheets.");
      }
    } finally {
      setIsRefreshing(false);
    }
  }, [startDate, endDate]);

  useEffect(() => {
    loadData(!dataRef.current, false);
    const interval = setInterval(() => loadData(false, false), 300000);
    return () => clearInterval(interval);
  }, [loadData]);

  const handleForceSync = useCallback(() => {
    loadData(true, true);
  }, [loadData]);

  // Stable card/table detail callbacks so React.memo prevents re-renders on unrelated state changes
  const handleWoUp3Click = useCallback((isCctv: boolean) => handleDetailClick('WO', 'UP3', true, isCctv), [handleDetailClick]);
  const handlePoUp3Click = useCallback((isCctv: boolean) => handleDetailClick('PO', 'UP3', true, isCctv), [handleDetailClick]);
  const handleWoUlpCardClick = useCallback((ulp: string, isCctv: boolean) => handleDetailClick('WO', ulp, true, isCctv), [handleDetailClick]);
  const handlePoUlpCardClick = useCallback((ulp: string, isCctv: boolean) => handleDetailClick('PO', ulp, true, isCctv), [handleDetailClick]);
  const handleOfficerClick = useCallback((type: 'WO' | 'PO', name: string, isCctv: boolean) => handleDetailClick(type, name, false, isCctv), [handleDetailClick]);
  const handleUlpTableClick = useCallback((type: 'WO' | 'PO', ulp: string, isCctv: boolean) => handleDetailClick(type, ulp, true, isCctv), [handleDetailClick]);
  const handleReguTableClick = useCallback((type: 'WO' | 'PO', regu: string, isCctv: boolean) => handleDetailClick(type, regu, false, isCctv, true), [handleDetailClick]);

  if (error && !data) {
    return (
      <div className="h-screen w-screen flex flex-col items-center justify-center bg-[#0a1128] text-white p-6 gap-6">
        <div className="bg-red-500/10 border border-red-500/50 p-8 rounded-lg max-w-2xl w-full text-center">
          <h2 className="text-2xl font-black text-red-500 tracking-widest uppercase mb-4">KESALAHAN SINKRONISASI</h2>
          <p className="text-white/80 font-bold mb-6">{error}</p>
          <div className="text-left bg-black/40 p-4 rounded text-xs font-mono text-brand-accent/80 space-y-2">
            <p className="font-bold text-white mb-1 underline">LANGKAH PERBAIKAN:</p>
            <p>1. Buka Google Sheet Anda.</p>
            <p>2. Klik menu <span className="text-white">File &gt; Share &gt; Publish to web</span>.</p>
            <p>3. Pilih <span className="text-white">"Entire Document"</span> dan <span className="text-white">"Comma-separated values (.csv)"</span>.</p>
            <p>4. Klik <span className="text-white">Publish</span>.</p>
            <p>5. Refresh halaman ini.</p>
          </div>
          <button 
            onClick={() => window.location.reload()}
            className="mt-8 bg-brand-accent text-[#0a1128] px-8 py-3 font-black tracking-widest uppercase hover:bg-white transition-colors"
          >
            COBA LAGI SEKARANG
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col relative overflow-hidden">
      {isRefreshing && (
        <div className="fixed top-0 left-0 w-full h-1 z-[100]">
          <motion.div 
            initial={{ x: "-100%" }} 
            animate={{ x: "100%" }} 
            transition={{ repeat: Infinity, duration: 1.5, ease: "linear" }}
            className="h-full bg-brand-accent w-full"
          />
        </div>
      )}

      <Header 
        activeTab={activeTab}
        onTabChange={setActiveTab}
      />
      <SubHeader 
        lastSync={data?.summary.lastSync || "MEMUAT..."} 
        summary={data?.summary || EMPTY_SUMMARY_PLACEHOLDER} 
        selectedUlp={selectedUlp}
        onUlpChange={setSelectedUlp}
        ulpList={filterList}
        startDate={startDate}
        endDate={endDate}
        onStartDateChange={setStartDate}
        onEndDateChange={setEndDate}
        activeTab={activeTab}
        selectedMonth={selectedMonth}
        onMonthChange={handleMonthChange}
        onForceSync={handleForceSync}
        isRefreshing={isRefreshing}
        syncError={syncError}
      />
      
      <main className="flex-1 p-6 flex flex-col gap-6 overflow-x-hidden">
        {!data ? (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 min-h-[600px] animate-pulse">
            <div className="lg:col-span-3 flex flex-col gap-6">
              <div className="h-44 rounded-2xl bg-white border border-gray-200 p-4 shadow-sm" />
              <div className="flex-1 min-h-[380px] rounded-2xl bg-white border border-gray-200 p-4 shadow-sm" />
            </div>
            <div className="lg:col-span-6 flex flex-col gap-6">
              <div className="h-[520px] rounded-2xl bg-white border border-gray-200 p-4 shadow-sm" />
              <div className="h-72 rounded-2xl bg-white border border-gray-200 p-4 shadow-sm" />
            </div>
            <div className="lg:col-span-3 flex flex-col gap-6">
              <div className="h-44 rounded-2xl bg-white border border-gray-200 p-4 shadow-sm" />
              <div className="flex-1 min-h-[380px] rounded-2xl bg-white border border-gray-200 p-4 shadow-sm" />
            </div>
          </div>
        ) : (
          <AnimatePresence mode="wait">
            <motion.div
              key={activeTab}
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -10 }}
              transition={{ duration: 0.3 }}
              className="transition-opacity"
            >
              {activeTab === 'CCTV' ? (
                <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 min-h-[600px]">
                  {/* Left Column - WO UP3 & ULP Cards */}
                  <div className="lg:col-span-3 flex flex-col">
                    <WOUP3Card 
                      totalWo={filteredData?.summary.distinctTotalWo || 0} 
                      totalWoCctv={filteredData?.summary.distinctTotalWoCctv || 0} 
                      onDetailClick={handleWoUp3Click}
                    />
                    <ULPStatsCard 
                      ulpData={filteredData?.ulpPerformance || []} 
                      onDetailClick={handleWoUlpCardClick}
                    />
                  </div>

                  {/* Center Column - Performance Tables */}
                  <div className="lg:col-span-6 flex flex-col gap-6">
                    <PerformanceTable 
                      data={filteredData?.officerPerformance || []} 
                      onDetailClick={handleOfficerClick}
                    />
                    <ULPPerformanceTable 
                      data={filteredData?.ulpPerformance || []} 
                      onDetailClick={handleUlpTableClick}
                    />
                    <ReguPerformanceTable 
                      data={filteredData?.reguPerformance || []} 
                      onDetailClick={handleReguTableClick}
                    />
                  </div>

                  {/* Right Column - PO UP3 & ULP Cards */}
                  <div className="lg:col-span-3 flex flex-col">
                    <POUP3Card 
                      totalPo={filteredData?.summary.distinctTotalPo || 0} 
                      totalPoCctv={filteredData?.summary.distinctTotalPoCctv || 0} 
                      onDetailClick={handlePoUp3Click}
                    />
                    <ULPPOStatsCard 
                      ulpData={filteredData?.ulpPerformance || []} 
                      onDetailClick={handlePoUlpCardClick}
                    />
                  </div>
                </div>
              ) : activeTab === 'ANOMALI' ? (
                <AnomaliPage data={filteredData?.anomali || data.anomali} />
              ) : activeTab === 'OVER_SLA' ? (
                <OverSLAPage 
                  data={filteredData?.overSla || data.overSla} 
                  onDetailClick={handleOverSLADetailClick}
                />
              ) : activeTab === 'RATING' ? (
                <RatingPage data={filteredData || data} />
              ) : activeTab === 'YANTEK_OPTIMITATION' ? (
                <YantekOptimitationPage 
                  data={filteredData || data} 
                  onDetailClick={handleDetailClick}
                  selectedMonth={selectedMonth}
                  globalSelectedUlp={selectedUlp}
                />
              ) : (
                <AdminPage anomaliList={data.anomali.anomaliList} vccData={data.vccData} />
              )}
            </motion.div>
          </AnimatePresence>
        )}
      </main>

      <DetailModal 
        isOpen={modalOpen}
        onClose={() => setModalOpen(false)}
        title={modalTitle}
        headers={modalHeaders}
        rows={modalRows}
      />

      <footer className="bg-white border-t border-gray-100 p-4 text-center">
        <p className="text-[10px] font-black text-gray-300 tracking-[0.5em] uppercase">
          © 2026 PLN ELECTRICITY SERVICES • REGIONAL SUMATERA BARAT • UL BUKITTINGGI
        </p>
      </footer>
    </div>
  );
}

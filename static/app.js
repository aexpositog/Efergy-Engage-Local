const ARC_LEN = 418.88;
const MAX_WATTS = 5000;

let useKw = false;
let liveMinutes = 30;
let allRecentPoints = [];
let gapThresholdS = 90;
let renderedCoords = [];
let zoomLevel = 1.0; // 1.0 = full window, up to 12.0
let panRatio = 1.0;  // 0.0 (oldest) to 1.0 (newest)

const PERIOD_COLORS = {
  valle: "#76BD1D",
  llano: "#F5A623",
  punta: "#E53935",
};
const PERIOD_LABELS = {
  valle: "Valle",
  llano: "Llano",
  punta: "Punta",
};

let currentPeriod = "day";
let currentMetric = "kwh";
let refDate = new Date();
let lastHistoryData = null;
let tariffMode = "single";
let deferredPrompt = null;

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}

window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredPrompt = e;
  const btn = document.getElementById("installBtn");
  if (btn) btn.style.display = "block";
});

document.getElementById("installBtn").addEventListener("click", async () => {
  if (!deferredPrompt) return;
  deferredPrompt.prompt();
  await deferredPrompt.userChoice;
  deferredPrompt = null;
  document.getElementById("installBtn").style.display = "none";
});

// Navigation
document.querySelectorAll(".nav-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".nav-btn").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    document.getElementById(`tab-${btn.dataset.tab}`).classList.add("active");
    if (btn.dataset.tab === "history") loadHistory();
  });
});

document.getElementById("unitToggle").addEventListener("click", () => {
  useKw = !useKw;
  document.getElementById("unitToggle").textContent = useKw ? "kW" : "W";
  fetchLive();
});

// Time window selector
document.querySelectorAll("#timePills button").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("#timePills button").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    liveMinutes = parseInt(btn.dataset.min, 10);
    document.getElementById("chartTitle").textContent = `GRÁFICA EN VIVO (${btn.textContent})`;
    zoomLevel = 1.0;
    panRatio = 1.0;
    fetchLive();
  });
});

// Zoom buttons & slider
document.getElementById("zoomInBtn").addEventListener("click", () => setZoom(zoomLevel * 1.6));
document.getElementById("zoomOutBtn").addEventListener("click", () => setZoom(zoomLevel / 1.6));
document.getElementById("zoomResetBtn").addEventListener("click", () => {
  zoomLevel = 1.0;
  panRatio = 1.0;
  updateZoomUI();
  renderSparkline();
});

const panSlider = document.getElementById("panSlider");
panSlider.addEventListener("input", () => {
  panRatio = parseFloat(panSlider.value) / 100.0;
  renderSparkline();
});

function setZoom(newZ) {
  zoomLevel = Math.max(1.0, Math.min(12.0, newZ));
  if (zoomLevel <= 1.02) {
    zoomLevel = 1.0;
    panRatio = 1.0;
  }
  updateZoomUI();
  renderSparkline();
}

function updateZoomUI() {
  document.getElementById("sparkZoomInfo").textContent = `Zoom: ${zoomLevel.toFixed(1)}x`;
  if (zoomLevel > 1.0) {
    panSlider.style.display = "block";
    panSlider.value = Math.round(panRatio * 100);
  } else {
    panSlider.style.display = "none";
  }
}

// Touch & Mouse Pan/Pinch on Sparkline
const sparkWrap = document.getElementById("sparkWrap");
let dragStartX = null;
let dragStartPan = 1.0;
let pinchStartDist = null;
let pinchStartZoom = 1.0;

sparkWrap.addEventListener("touchstart", (e) => {
  if (e.touches.length === 2) {
    pinchStartDist = Math.hypot(
      e.touches[0].clientX - e.touches[1].clientX,
      e.touches[0].clientY - e.touches[1].clientY
    );
    pinchStartZoom = zoomLevel;
    dragStartX = null;
  } else if (e.touches.length === 1) {
    dragStartX = e.touches[0].clientX;
    dragStartPan = panRatio;
    inspectPointAt(e.touches[0].clientX);
  }
}, { passive: true });

sparkWrap.addEventListener("touchmove", (e) => {
  if (e.touches.length === 2 && pinchStartDist) {
    const dist = Math.hypot(
      e.touches[0].clientX - e.touches[1].clientX,
      e.touches[0].clientY - e.touches[1].clientY
    );
    setZoom(pinchStartZoom * (dist / pinchStartDist));
  } else if (e.touches.length === 1 && dragStartX !== null) {
    if (zoomLevel > 1.0) {
      const dx = e.touches[0].clientX - dragStartX;
      const w = sparkWrap.clientWidth || 300;
      panRatio = Math.max(0, Math.min(1, dragStartPan - (dx / w) / zoomLevel * 1.5));
      updateZoomUI();
      renderSparkline();
    } else {
      inspectPointAt(e.touches[0].clientX);
    }
  }
}, { passive: true });

sparkWrap.addEventListener("touchend", () => {
  pinchStartDist = null;
  dragStartX = null;
});

sparkWrap.addEventListener("wheel", (e) => {
  e.preventDefault();
  setZoom(zoomLevel * (e.deltaY < 0 ? 1.25 : 0.8));
}, { passive: false });

sparkWrap.addEventListener("mousemove", (e) => {
  if (e.buttons === 1 && zoomLevel > 1.0) {
    if (dragStartX === null) {
      dragStartX = e.clientX;
      dragStartPan = panRatio;
    } else {
      const dx = e.clientX - dragStartX;
      const w = sparkWrap.clientWidth || 300;
      panRatio = Math.max(0, Math.min(1, dragStartPan - (dx / w) / zoomLevel * 1.5));
      updateZoomUI();
      renderSparkline();
    }
  } else {
    dragStartX = null;
    inspectPointAt(e.clientX);
  }
});

function sliceVisiblePoints(points, zoom, pan) {
  if (!points.length) return [];
  if (zoom <= 1.0) return points;
  const total = points.length;
  const winCount = Math.max(4, Math.round(total / zoom));
  const maxStart = Math.max(0, total - winCount);
  const startIdx = Math.round(maxStart * pan);
  return points.slice(startIdx, startIdx + winCount);
}

function getVisiblePoints() {
  return sliceVisiblePoints(allRecentPoints, zoomLevel, panRatio);
}

function inspectChartAt(cfg, clientX, clientY) {
  if (!cfg.coords.length) return;
  const svgEl = document.getElementById(cfg.svgId);
  const rect = svgEl.getBoundingClientRect();
  const rel = cfg.rotated
    ? Math.max(0, Math.min(1, (clientY - rect.top) / (rect.height || 1)))
    : Math.max(0, Math.min(1, (clientX - rect.left) / (rect.width || 1)));
  const targetX = rel * cfg.W;
  let best = cfg.coords[0];
  let bestDist = Math.abs(best.x - targetX);
  for (let i = 1; i < cfg.coords.length; i++) {
    const d = Math.abs(cfg.coords[i].x - targetX);
    if (d < bestDist) {
      bestDist = d;
      best = cfg.coords[i];
    }
  }
  const dt = new Date(best.p.t * 1000);
  const datePart = cfg.showDate ? dt.toLocaleDateString("es-ES", { day: "2-digit", month: "2-digit" }) + " " : "";
  const timeStr = dt.toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const pLabel = PERIOD_LABELS[best.p.p] || "";
  document.getElementById(cfg.tooltipId).textContent = `${datePart}${timeStr} — ${Math.round(best.p.w)} W (${pLabel})`;

  const ch = document.getElementById(cfg.crosshairId);
  const cur = document.getElementById(cfg.cursorId);
  ch.setAttribute("x1", best.x.toFixed(1));
  ch.setAttribute("x2", best.x.toFixed(1));
  ch.style.display = "block";
  cur.setAttribute("cx", best.x.toFixed(1));
  cur.setAttribute("cy", best.y.toFixed(1));
  cur.setAttribute("fill", PERIOD_COLORS[best.p.p] || "#1D2327");
  cur.style.display = "block";
}

function inspectPointAt(clientX) {
  inspectChartAt({
    coords: renderedCoords,
    svgId: "sparkSvg",
    tooltipId: "sparkTooltip",
    crosshairId: "sparkCrosshair",
    cursorId: "sparkCursor",
    W: 320,
    rotated: false,
    showDate: false,
  }, clientX, 0);
}

sparkWrap.addEventListener("mouseleave", () => {
  document.getElementById("sparkCrosshair").style.display = "none";
  document.getElementById("sparkCursor").style.display = "none";
});

async function fetchLive() {
  try {
    const res = await fetch(`/api/live?minutes=${liveMinutes}`);
    const data = await res.json();
    if (data.error) throw new Error(data.error);

    // Status pill
    const dot = document.getElementById("statusDot");
    const stText = document.getElementById("statusText");
    if (data.age_seconds !== null && data.age_seconds <= 30) {
      dot.className = "dot live";
      stText.textContent = `En vivo • ${data.age_seconds}s`;
    } else {
      dot.className = "dot stale";
      stText.textContent = data.age_seconds !== null ? `Hace ${data.age_seconds}s` : "Sin datos";
    }

    // Active period badge
    const badge = document.getElementById("activePeriodBadge");
    badge.textContent = `${data.active_period} (${data.active_rate.toFixed(2)} €)`;
    badge.className = `period-badge ${data.active_period.toLowerCase()}`;

    // Gauge
    const w = data.watts || 0;
    const ratio = Math.min(1, Math.max(0, w / MAX_WATTS));
    const arc = document.getElementById("gaugeArc");
    arc.style.strokeDashoffset = (ARC_LEN * (1 - ratio)).toFixed(2);
    arc.style.stroke = w < 1000 ? "#76BD1D" : w < 2500 ? "#F5A623" : "#E53935";

    document.getElementById("liveWatts").textContent = useKw ? (w / 1000).toFixed(2) : Math.round(w);
    document.getElementById("liveUnit").textContent = useKw ? "kW" : "W";
    document.getElementById("liveCostHour").textContent = `${data.est_eur_hour.toFixed(3)} €/h`;
    document.getElementById("estDay").textContent = `${data.est_eur_day.toFixed(2)} €/día`;
    document.getElementById("lastAge").textContent = data.age_seconds !== null ? `Hace ${data.age_seconds}s` : "--";

    // Summary cards
    document.getElementById("costToday").textContent = `${data.cost_today.toFixed(2)} €`;
    document.getElementById("kwhToday").textContent = `${data.kwh_today.toFixed(2)} kWh`;
    document.getElementById("costYesterday").textContent = `${data.cost_yesterday.toFixed(2)} €`;
    document.getElementById("kwhYesterday").textContent = `${data.kwh_yesterday.toFixed(2)} kWh`;
    document.getElementById("costWeek").textContent = `${data.cost_week.toFixed(2)} €`;
    document.getElementById("kwhWeek").textContent = `${data.kwh_week.toFixed(2)} kWh`;
    document.getElementById("costMonth").textContent = `${data.cost_month_energy.toFixed(2)} €`;
    document.getElementById("kwhMonth").textContent = `${data.kwh_month.toFixed(2)} kWh`;

    // Budget & breakdown & forecast
    const budget = data.settings.monthly_budget_eur || 60;
    const totalNow = data.cost_month_total || 0;
    const pct = Math.min(100, Math.round((totalNow / budget) * 100));
    const bar = document.getElementById("budgetBar");
    bar.style.width = `${pct}%`;
    bar.style.background = pct < 75 ? "#76BD1D" : pct < 95 ? "#F5A623" : "#E53935";
    document.getElementById("budgetPct").textContent = `${pct}%`;
    document.getElementById("budgetUsed").textContent = `Total actual: ${totalNow.toFixed(2)} €`;
    document.getElementById("budgetTotal").textContent = `Objetivo: ${budget.toFixed(2)} €`;

    document.getElementById("bdEnergy").textContent = `${data.cost_month_energy.toFixed(2)} €`;
    document.getElementById("bdPower").textContent = `${data.cost_month_power.toFixed(2)} €`;
    document.getElementById("bdOther").textContent = `${data.cost_month_other.toFixed(2)} €`;
    document.getElementById("bdTaxes").textContent = `${data.cost_month_taxes.toFixed(2)} €`;

    const splitEl = document.getElementById("bdPeriodSplit");
    if (data.settings.tariff_mode === "2.0td") {
      splitEl.style.display = "flex";
      const pk = data.month_by_period.punta || 0;
      const lk = data.month_by_period.llano || 0;
      const vk = data.month_by_period.valle || 0;
      const totK = pk + lk + vk || 1;
      document.getElementById("bdPunta").textContent = `Punta: ${pk.toFixed(1)} kWh (${Math.round((pk / totK) * 100)}%)`;
      document.getElementById("bdLlano").textContent = `Llano: ${lk.toFixed(1)} kWh (${Math.round((lk / totK) * 100)}%)`;
      document.getElementById("bdValle").textContent = `Valle: ${vk.toFixed(1)} kWh (${Math.round((vk / totK) * 100)}%)`;
    } else {
      splitEl.style.display = "none";
    }

    document.getElementById("forecastTotal").textContent = `${data.forecast_month_total.toFixed(2)} €`;
    document.getElementById("forecastSub").textContent =
      `Elec. est. ${data.forecast_month_energy.toFixed(2)} € + Fijo/imp. ${data.forecast_month_fixed_taxes.toFixed(2)} €`;

    allRecentPoints = data.recent || [];
    gapThresholdS = data.gap_threshold_s || 90;
    updateZoomUI();
    renderSparkline();
  } catch (err) {
    document.getElementById("statusDot").className = "dot stale";
    document.getElementById("statusText").textContent = "Sin conexión";
  }
}

function drawTariffChart(cfg) {
  const segGroup = document.getElementById(cfg.segId);
  segGroup.innerHTML = "";
  const points = cfg.points;
  if (!points.length) {
    document.getElementById(cfg.startLblId).textContent = "--:--";
    document.getElementById(cfg.midLblId).textContent = "--:--";
    document.getElementById(cfg.endLblId).textContent = "--:--";
    document.getElementById(cfg.minLblId).textContent = "Mín: --";
    document.getElementById(cfg.maxLblId).textContent = "Máx: --";
    return [];
  }

  const vals = points.map((p) => p.w);
  const minV = Math.min(...vals);
  const maxV = Math.max(...vals);
  const pad = Math.max(20, (maxV - minV) * 0.15);
  const lo = Math.max(0, minV - pad);
  const hi = maxV + pad;
  const W = cfg.W;
  const H = cfg.H;

  const tMin = points[0].t;
  const tMax = points[points.length - 1].t;
  const tSpan = Math.max(1, tMax - tMin);

  const coords = points.map((p) => {
    const x = points.length === 1 ? W / 2 : ((p.t - tMin) / tSpan) * W;
    const y = H - ((p.w - lo) / (hi - lo || 1)) * (H - 8) - 4;
    return { x, y, p };
  });

  const runs = [];
  let curRun = [coords[0]];
  for (let i = 1; i < coords.length; i++) {
    const prev = coords[i - 1];
    const curr = coords[i];
    const isGap = (curr.p.t - prev.p.t) > cfg.gapS;
    const periodChanged = curr.p.p !== prev.p.p;
    if (isGap) {
      runs.push({ period: prev.p.p || "valle", pts: curRun });
      curRun = [curr];
    } else if (periodChanged) {
      curRun.push(curr);
      runs.push({ period: prev.p.p || "valle", pts: curRun });
      curRun = [curr];
    } else {
      curRun.push(curr);
    }
  }
  runs.push({ period: curRun[0].p.p || "valle", pts: curRun });

  const svgNS = "http://www.w3.org/2000/svg";
  runs.forEach((run) => {
    if (run.pts.length < 2) return;
    const color = PERIOD_COLORS[run.period] || "#76BD1D";
    const dLine = run.pts.map((c, i) => `${i === 0 ? "M" : "L"}${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(" ");
    const dArea = `${dLine} L${run.pts[run.pts.length - 1].x.toFixed(1)},${H} L${run.pts[0].x.toFixed(1)},${H} Z`;

    const area = document.createElementNS(svgNS, "path");
    area.setAttribute("d", dArea);
    area.setAttribute("fill", color);
    area.setAttribute("fill-opacity", "0.18");
    segGroup.appendChild(area);

    const path = document.createElementNS(svgNS, "path");
    path.setAttribute("d", dLine);
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", color);
    path.setAttribute("stroke-width", cfg.strokeWidth || "2.3");
    path.setAttribute("stroke-linejoin", "round");
    path.setAttribute("stroke-linecap", "round");
    segGroup.appendChild(path);
  });

  const multiDay = (tMax - tMin) > 86400;
  const fmtT = (ts) => {
    const d = new Date(ts * 1000);
    const hm = d.toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" });
    return multiDay ? `${d.toLocaleDateString("es-ES", { day: "2-digit", month: "2-digit" })} ${hm}` : hm;
  };
  document.getElementById(cfg.startLblId).textContent = fmtT(tMin);
  document.getElementById(cfg.midLblId).textContent = fmtT(Math.round((tMin + tMax) / 2));
  document.getElementById(cfg.endLblId).textContent = fmtT(tMax);
  document.getElementById(cfg.minLblId).textContent = `Mín: ${Math.round(minV)} W`;
  document.getElementById(cfg.maxLblId).textContent = `Máx: ${Math.round(maxV)} W`;
  return coords;
}

function renderSparkline() {
  renderedCoords = drawTariffChart({
    points: getVisiblePoints(),
    segId: "sparkSegments",
    startLblId: "sparkStart",
    midLblId: "sparkMid",
    endLblId: "sparkEnd",
    minLblId: "sparkMin",
    maxLblId: "sparkMax",
    gapS: gapThresholdS,
    W: 320,
    H: 105,
    strokeWidth: "2.3",
  });
  if (fsIsOpen && fsIsLive) renderFsChart();
}

// History
const todayIso = new Date().toISOString().slice(0, 10);
document.getElementById("rangeStart").value = todayIso;
document.getElementById("rangeEnd").value = todayIso;

document.querySelectorAll("#periodTabs button").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("#periodTabs button").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    currentPeriod = btn.dataset.period;
    const isCustom = currentPeriod === "custom";
    document.getElementById("dateNav").style.display = isCustom ? "none" : "flex";
    document.getElementById("customRange").style.display = isCustom ? "flex" : "none";
    refDate = new Date();
    loadHistory();
  });
});

document.getElementById("applyRangeBtn").addEventListener("click", loadHistory);

document.querySelectorAll("#metricSwitch button").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("#metricSwitch button").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    currentMetric = btn.dataset.metric;
    if (lastHistoryData) renderBars(lastHistoryData);
  });
});

document.getElementById("prevDate").addEventListener("click", () => shiftDate(-1));
document.getElementById("nextDate").addEventListener("click", () => shiftDate(1));

function shiftDate(dir) {
  if (currentPeriod === "day") refDate.setDate(refDate.getDate() + dir);
  else if (currentPeriod === "week") refDate.setDate(refDate.getDate() + dir * 7);
  else if (currentPeriod === "month") refDate.setMonth(refDate.getMonth() + dir);
  else if (currentPeriod === "year") refDate.setFullYear(refDate.getFullYear() + dir);
  loadHistory();
}

function formatRefDate() {
  const opts =
    currentPeriod === "day"
      ? { weekday: "short", day: "numeric", month: "short" }
      : currentPeriod === "month"
      ? { month: "long", year: "numeric" }
      : currentPeriod === "year"
      ? { year: "numeric" }
      : { day: "numeric", month: "short", year: "numeric" };
  return refDate.toLocaleDateString("es-ES", opts);
}

async function loadHistory() {
  let url = `/api/history?period=${currentPeriod}`;
  if (currentPeriod === "custom") {
    const s = document.getElementById("rangeStart").value;
    const e = document.getElementById("rangeEnd").value;
    url += `&start=${s}&end=${e}`;
  } else {
    document.getElementById("dateLabel").textContent = formatRefDate();
    url += `&date=${refDate.toISOString().slice(0, 10)}`;
  }
  const res = await fetch(url);
  const data = await res.json();
  lastHistoryData = data;
  document.getElementById("histTotalKwh").textContent = `${data.total_kwh.toFixed(2)} kWh`;
  document.getElementById("histTotalCost").textContent = `${data.total_cost.toFixed(2)} €`;
  renderBars(data);
}

function renderBars(data) {
  const container = document.getElementById("barsContainer");
  container.innerHTML = "";
  const bars = data.bars || [];
  const maxVal = Math.max(0.01, ...bars.map((b) => b[currentMetric]));

  bars.forEach((b) => {
    const col = document.createElement("div");
    col.className = "bar-col";
    const totalVal = b[currentMetric] || 0;
    const pct = totalVal > 0 ? Math.max(3, Math.round((totalVal / maxVal) * 100)) : 2;

    const stack = document.createElement("div");
    stack.className = "bar-stack";
    stack.style.height = `${pct}%`;

    const suf = currentMetric === "kwh" ? "_kwh" : "_cost";
    const vVal = b[`valle${suf}`] || 0;
    const lVal = b[`llano${suf}`] || 0;
    const pVal = b[`punta${suf}`] || 0;
    const sumParts = vVal + lVal + pVal;

    if (sumParts > 0) {
      [
        ["seg-valle", vVal],
        ["seg-llano", lVal],
        ["seg-punta", pVal],
      ].forEach(([cls, val]) => {
        if (val <= 0) return;
        const seg = document.createElement("div");
        seg.className = cls;
        seg.style.height = `${(val / sumParts) * 100}%`;
        stack.appendChild(seg);
      });
    } else {
      const seg = document.createElement("div");
      seg.className = b.period ? `seg-${b.period}` : "seg-valle";
      seg.style.height = "100%";
      stack.appendChild(seg);
    }

    const lbl = document.createElement("span");
    lbl.className = "bar-lbl";
    lbl.textContent = b.label;

    col.appendChild(stack);
    col.appendChild(lbl);
    col.addEventListener("click", () => {
      document.querySelectorAll(".bar-col").forEach((c) => c.classList.remove("selected"));
      col.classList.add("selected");
      document.getElementById("barTooltip").textContent =
        `${b.label}: ${b.kwh.toFixed(2)} kWh (${b.cost.toFixed(2)} €) • ` +
        `P ${b.punta_kwh.toFixed(2)} / L ${b.llano_kwh.toFixed(2)} / V ${b.valle_kwh.toFixed(2)}`;
    });
    container.appendChild(col);
  });
}

// Settings & Tariff Mode
function updateTariffBoxesVisibility() {
  const sw = (document.getElementById("inpSwitchDate").value || "").trim();
  const prev = document.getElementById("inpPrevTariffMode").value || "2.0td";
  const showSingle = tariffMode === "single" || (sw !== "" && prev === "single");
  const showTd20 = tariffMode === "2.0td" || (sw !== "" && prev === "2.0td");
  document.getElementById("singleTariffBox").style.display = showSingle ? "block" : "none";
  document.getElementById("td20TariffBox").style.display = showTd20 ? "block" : "none";
  document.getElementById("prevPowerBox").style.display = sw !== "" ? "block" : "none";
}

function applyTariffModeUI(mode) {
  tariffMode = mode;
  document.querySelectorAll("#tariffModeSwitch button").forEach((b) => {
    b.classList.toggle("active", b.dataset.mode === mode);
  });
  updateTariffBoxesVisibility();
}

document.querySelectorAll("#tariffModeSwitch button").forEach((btn) => {
  btn.addEventListener("click", () => applyTariffModeUI(btn.dataset.mode));
});
document.getElementById("inpSwitchDate").addEventListener("change", updateTariffBoxesVisibility);
document.getElementById("inpPrevTariffMode").addEventListener("change", updateTariffBoxesVisibility);

async function loadSettings() {
  const res = await fetch("/api/settings");
  const s = await res.json();
  document.getElementById("inpSwitchDate").value = s.tariff_switch_date || "";
  document.getElementById("inpPrevTariffMode").value = s.prev_tariff_mode || "2.0td";
  applyTariffModeUI(s.tariff_mode || "2.0td");
  document.getElementById("inpTariff").value = s.tariff_eur_kwh;
  document.getElementById("inpPunta").value = s.tariff_punta ?? 0.195;
  document.getElementById("inpLlano").value = s.tariff_llano ?? 0.116;
  document.getElementById("inpValle").value = s.tariff_valle ?? 0.079;
  document.getElementById("inpPowerPuntaKw").value = s.power_punta_kw ?? 4.60;
  document.getElementById("inpPowerValleKw").value = s.power_valle_kw ?? 4.60;
  document.getElementById("inpPricePowerPunta").value = s.price_power_punta ?? 0.076;
  document.getElementById("inpPricePowerValle").value = s.price_power_valle ?? 0.007;
  document.getElementById("inpPrevPricePowerPunta").value = s.prev_price_power_punta ?? 0.076;
  document.getElementById("inpPrevPricePowerValle").value = s.prev_price_power_valle ?? 0.007;
  document.getElementById("inpRentalDay").value = s.meter_rental_day ?? 0.0266;
  document.getElementById("inpBonoDay").value = s.bono_social_day ?? 0.024688;
  document.getElementById("inpElecTax").value = s.elec_tax_pct ?? 5.11269;
  document.getElementById("inpIva").value = s.iva_pct ?? 21.0;
  document.getElementById("inpBudget").value = s.monthly_budget_eur;
  document.getElementById("inpVoltage").value = s.voltage;
  document.getElementById("inpPF").value = s.power_factor;
  document.getElementById("inpOffsetW").value = s.power_offset_w ?? 250;
}

document.getElementById("settingsForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const payload = {
    tariff_mode: tariffMode,
    tariff_switch_date: document.getElementById("inpSwitchDate").value || "",
    prev_tariff_mode: document.getElementById("inpPrevTariffMode").value || "2.0td",
    tariff_eur_kwh: parseFloat(document.getElementById("inpTariff").value) || 0.15,
    tariff_punta: parseFloat(document.getElementById("inpPunta").value) || 0.195,
    tariff_llano: parseFloat(document.getElementById("inpLlano").value) || 0.116,
    tariff_valle: parseFloat(document.getElementById("inpValle").value) || 0.079,
    power_punta_kw: parseFloat(document.getElementById("inpPowerPuntaKw").value) || 0,
    power_valle_kw: parseFloat(document.getElementById("inpPowerValleKw").value) || 0,
    price_power_punta: parseFloat(document.getElementById("inpPricePowerPunta").value) || 0,
    price_power_valle: parseFloat(document.getElementById("inpPricePowerValle").value) || 0,
    prev_price_power_punta: parseFloat(document.getElementById("inpPrevPricePowerPunta").value) || 0,
    prev_price_power_valle: parseFloat(document.getElementById("inpPrevPricePowerValle").value) || 0,
    meter_rental_day: parseFloat(document.getElementById("inpRentalDay").value) || 0,
    bono_social_day: parseFloat(document.getElementById("inpBonoDay").value) || 0,
    elec_tax_pct: parseFloat(document.getElementById("inpElecTax").value) || 0,
    iva_pct: parseFloat(document.getElementById("inpIva").value) || 0,
    monthly_budget_eur: parseFloat(document.getElementById("inpBudget").value) || 60,
    voltage: parseFloat(document.getElementById("inpVoltage").value) || 230,
    power_factor: parseFloat(document.getElementById("inpPF").value) || 0.6,
    power_offset_w: parseFloat(document.getElementById("inpOffsetW").value) || 0,
  };
  await fetch("/api/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const msg = document.getElementById("saveMsg");
  msg.textContent = "Ajustes guardados correctamente";
  setTimeout(() => (msg.textContent = ""), 3000);
  fetchLive();
});

loadSettings();
fetchLive();
setInterval(fetchLive, 10000);

// === FULLSCREEN CHART MODAL ===
let fsIsOpen = false;
let fsIsLive = true;
let fsIsRotated = false;
let fsPoints = [];
let fsGapS = 90;
let fsCoords = [];
let fsZoom = 1.0;
let fsPan = 1.0;

const chartModal = document.getElementById("chartModal");
const fsWrap = document.getElementById("fsWrap");
const fsPanSlider = document.getElementById("fsPanSlider");

function toLocalInputStr(d) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function updateFsZoomUI() {
  document.getElementById("fsZoomInfo").textContent = `Zoom: ${fsZoom.toFixed(1)}x`;
  if (fsZoom > 1.0) {
    fsPanSlider.style.display = "block";
    fsPanSlider.value = Math.round(fsPan * 100);
  } else {
    fsPanSlider.style.display = "none";
  }
}

function renderFsChart() {
  const src = fsIsLive ? allRecentPoints : fsPoints;
  const gap = fsIsLive ? gapThresholdS : fsGapS;
  const vis = sliceVisiblePoints(src, fsZoom, fsPan);
  fsCoords = drawTariffChart({
    points: vis,
    segId: "fsSegments",
    startLblId: "fsStartLbl",
    midLblId: "fsMidLbl",
    endLblId: "fsEndLbl",
    minLblId: "fsMin",
    maxLblId: "fsMax",
    gapS: gap,
    W: 800,
    H: 290,
    strokeWidth: "2.5",
  });
}

function setFsZoom(newZ) {
  fsZoom = Math.max(1.0, Math.min(16.0, newZ));
  if (fsZoom <= 1.02) {
    fsZoom = 1.0;
    fsPan = 1.0;
  }
  updateFsZoomUI();
  renderFsChart();
}

document.getElementById("fullscreenChartBtn").addEventListener("click", () => {
  fsIsOpen = true;
  fsIsLive = true;
  fsZoom = 1.0;
  fsPan = 1.0;
  const now = new Date();
  const start = new Date(now.getTime() - liveMinutes * 60000);
  document.getElementById("fsStart").value = toLocalInputStr(start);
  document.getElementById("fsEnd").value = toLocalInputStr(now);
  document.getElementById("fsLiveBtn").classList.add("active");
  document.getElementById("fsTitle").textContent = document.getElementById("chartTitle").textContent;
  chartModal.style.display = "flex";
  updateFsZoomUI();
  renderFsChart();
});

document.getElementById("fsCloseBtn").addEventListener("click", () => {
  fsIsOpen = false;
  fsIsRotated = false;
  chartModal.classList.remove("fs-rotated");
  document.getElementById("fsRotateBtn").classList.remove("active");
  if (screen.orientation && screen.orientation.unlock) {
    try { screen.orientation.unlock(); } catch (_) {}
  }
  chartModal.style.display = "none";
});

document.getElementById("fsRotateBtn").addEventListener("click", async () => {
  let locked = false;
  if (screen.orientation && screen.orientation.lock) {
    try {
      if (!fsIsRotated) {
        await screen.orientation.lock("landscape");
      } else {
        screen.orientation.unlock();
      }
      locked = true;
    } catch (_) {}
  }
  fsIsRotated = !fsIsRotated;
  document.getElementById("fsRotateBtn").classList.toggle("active", fsIsRotated);
  if (!locked) {
    chartModal.classList.toggle("fs-rotated", fsIsRotated);
  }
});

document.getElementById("fsZoomInBtn").addEventListener("click", () => setFsZoom(fsZoom * 1.6));
document.getElementById("fsZoomOutBtn").addEventListener("click", () => setFsZoom(fsZoom / 1.6));
document.getElementById("fsZoomResetBtn").addEventListener("click", () => setFsZoom(1.0));
fsPanSlider.addEventListener("input", () => {
  fsPan = parseFloat(fsPanSlider.value) / 100.0;
  renderFsChart();
});

document.getElementById("fsLiveBtn").addEventListener("click", () => {
  fsIsLive = true;
  document.getElementById("fsLiveBtn").classList.add("active");
  document.getElementById("fsTitle").textContent = document.getElementById("chartTitle").textContent;
  fsZoom = 1.0;
  fsPan = 1.0;
  updateFsZoomUI();
  renderFsChart();
});

document.getElementById("fsApplyBtn").addEventListener("click", async () => {
  const s = document.getElementById("fsStart").value;
  const e = document.getElementById("fsEnd").value;
  if (!s || !e) return;
  fsIsLive = false;
  document.getElementById("fsLiveBtn").classList.remove("active");
  document.getElementById("fsTitle").textContent = "GRÁFICA POR FECHAS";
  document.getElementById("fsTooltip").textContent = "Cargando rango...";
  const res = await fetch(`/api/range?start=${encodeURIComponent(s)}&end=${encodeURIComponent(e)}`);
  const data = await res.json();
  fsPoints = data.recent || [];
  fsGapS = data.gap_threshold_s || 90;
  fsZoom = 1.0;
  fsPan = 1.0;
  updateFsZoomUI();
  renderFsChart();
  document.getElementById("fsTooltip").textContent = `${fsPoints.length} puntos mostrados (${data.count || 0} lecturas)`;
});

function inspectFsAt(clientX, clientY) {
  inspectChartAt({
    coords: fsCoords,
    svgId: "fsSvg",
    tooltipId: "fsTooltip",
    crosshairId: "fsCrosshair",
    cursorId: "fsCursor",
    W: 800,
    rotated: chartModal.classList.contains("fs-rotated"),
    showDate: true,
  }, clientX, clientY);
}

let fsDragStart = null;
let fsDragPan = 1.0;
let fsPinchDist = null;
let fsPinchZoom = 1.0;

fsWrap.addEventListener("touchstart", (e) => {
  if (e.touches.length === 2) {
    fsPinchDist = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
    fsPinchZoom = fsZoom;
    fsDragStart = null;
  } else if (e.touches.length === 1) {
    const rotated = chartModal.classList.contains("fs-rotated");
    fsDragStart = rotated ? e.touches[0].clientY : e.touches[0].clientX;
    fsDragPan = fsPan;
    inspectFsAt(e.touches[0].clientX, e.touches[0].clientY);
  }
}, { passive: true });

fsWrap.addEventListener("touchmove", (e) => {
  if (e.touches.length === 2 && fsPinchDist) {
    const dist = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
    setFsZoom(fsPinchZoom * (dist / fsPinchDist));
  } else if (e.touches.length === 1 && fsDragStart !== null) {
    if (fsZoom > 1.0) {
      const rotated = chartModal.classList.contains("fs-rotated");
      const pos = rotated ? e.touches[0].clientY : e.touches[0].clientX;
      const w = (rotated ? fsWrap.clientHeight : fsWrap.clientWidth) || 500;
      fsPan = Math.max(0, Math.min(1, fsDragPan - ((pos - fsDragStart) / w) / fsZoom * 1.5));
      updateFsZoomUI();
      renderFsChart();
    } else {
      inspectFsAt(e.touches[0].clientX, e.touches[0].clientY);
    }
  }
}, { passive: true });

fsWrap.addEventListener("touchend", () => { fsPinchDist = null; fsDragStart = null; });
fsWrap.addEventListener("wheel", (e) => { e.preventDefault(); setFsZoom(fsZoom * (e.deltaY < 0 ? 1.25 : 0.8)); }, { passive: false });
fsWrap.addEventListener("mousemove", (e) => {
  if (e.buttons === 1 && fsZoom > 1.0) {
    const rotated = chartModal.classList.contains("fs-rotated");
    const pos = rotated ? e.clientY : e.clientX;
    if (fsDragStart === null) {
      fsDragStart = pos;
      fsDragPan = fsPan;
    } else {
      const w = (rotated ? fsWrap.clientHeight : fsWrap.clientWidth) || 500;
      fsPan = Math.max(0, Math.min(1, fsDragPan - ((pos - fsDragStart) / w) / fsZoom * 1.5));
      updateFsZoomUI();
      renderFsChart();
    }
  } else {
    fsDragStart = null;
    inspectFsAt(e.clientX, e.clientY);
  }
});
fsWrap.addEventListener("mouseleave", () => {
  document.getElementById("fsCrosshair").style.display = "none";
  document.getElementById("fsCursor").style.display = "none";
});

// === EXPORT TAB ===
document.getElementById("expStart").value = todayIso;
document.getElementById("expEnd").value = todayIso;

function triggerExport(fmt) {
  const s = document.getElementById("expStart").value;
  const e = document.getElementById("expEnd").value;
  const g = document.getElementById("expGranularity").value;
  const msg = document.getElementById("expMsg");
  if (!s || !e) {
    msg.textContent = "Selecciona fecha de inicio y fin";
    return;
  }
  msg.textContent = `Descargando ${fmt.toUpperCase()}...`;
  const url = `/api/export?start=${encodeURIComponent(s)}&end=${encodeURIComponent(e)}&format=${encodeURIComponent(fmt)}&granularity=${encodeURIComponent(g)}`;
  const a = document.createElement("a");
  a.href = url;
  a.download = "";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => (msg.textContent = ""), 3500);
}

document.getElementById("expCsvBtn").addEventListener("click", () => triggerExport("csv"));
document.getElementById("expXlsBtn").addEventListener("click", () => triggerExport("xls"));

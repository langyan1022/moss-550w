(() => {
  "use strict";

  const workbench = document.getElementById("equipment-workbench");
  if (!workbench) return;
  const byId = (id) => document.getElementById(id);
  const format = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });
  const collator = new Intl.Collator("zh-CN", { numeric: true });
  const knownStatus = {
    ok: { label: "正常", marker: "ok" },
    warn: { label: "温度偏高", marker: "warn" },
    idle: { label: "待机", marker: "stale" }
  };
  const minimumC = 45;
  const maximumC = 90;
  const devices = [
    { id: "P–101", name: "主循环泵", area: "北泵房", load: 78, temperature: 76.4, rise: 1.0 },
    { id: "P–102", name: "回流泵", area: "南泵房", load: 51, temperature: 64.8, rise: .56 },
    { id: "HX–210", name: "一号换热器", area: "换热跨", load: 64, temperature: 60.2, rise: .41 },
    { id: "HX–211", name: "二号换热器", area: "换热跨", load: 36, temperature: 51.9, rise: .17 },
    { id: "V–314", name: "调节阀组", area: "回流廊道", load: 42, temperature: 48.6, rise: -.21 },
    { id: "P–103", name: "备用泵", area: "南泵房", load: 0, temperature: 28.3, rise: .03 }
  ];
  const historyShape = [-11.8, -9.8, -10.4, -7.2, -5.5, -7.9, -4.1, -2.3, -3.2, -.8, 0];
  const settingsForm = byId("display-settings");
  const thresholdInput = byId("warning-limit");
  const limitError = byId("limit-error");
  const queryInput = byId("work-search");
  const filterControl = byId("work-filter");
  const tableRows = byId("work-rows");
  const sortButtons = [...workbench.querySelectorAll(".we2-work-sort")];
  const observation = byId("observation-body");
  const canvas = byId("work-trend");
  const inspectionButton = byId("inspection-edit");
  const inspectionDialog = byId("inspection-dialog");
  const toast = byId("work-toast");
  const inspectionQueue = new Set();
  const config = { unit: "c", thresholdC: 72 };
  const sort = { key: "id", direction: "ascending" };
  let selectedId = "P–101";
  let activeDevice;
  let draftUnit = config.unit;
  let pendingInspection;
  let toastOrigin;

  function activateTabs(tablist) {
    const tabs = [...tablist.querySelectorAll('[role="tab"]')];
    function select(tab, followFocus = false) {
      for (const item of tabs) {
        const selected = item === tab;
        item.setAttribute("aria-selected", String(selected));
        item.tabIndex = selected ? 0 : -1;
        byId(item.getAttribute("aria-controls")).hidden = !selected;
      }
      if (followFocus) tab.focus();
    }

    tabs.forEach((tab, index) => {
      tab.addEventListener("click", () => select(tab));
      tab.addEventListener("keydown", (event) => {
        let destination;
        if (event.key === "ArrowLeft") destination = (index + tabs.length - 1) % tabs.length;
        if (event.key === "ArrowRight") destination = (index + 1) % tabs.length;
        if (event.key === "Home") destination = 0;
        if (event.key === "End") destination = tabs.length - 1;
        if (destination === undefined) return;
        event.preventDefault();
        select(tabs[destination], true);
      });
    });
  }

  function unitLabel(unit = config.unit) {
    return unit === "f" ? "°F" : "°C";
  }

  function displayedDegrees(celsius, unit = config.unit) {
    return unit === "f" ? celsius * 9 / 5 + 32 : celsius;
  }

  function canonicalDegrees(value, unit) {
    return unit === "f" ? Number(((value - 32) * 5 / 9).toFixed(10)) : value;
  }

  function degreesText(value, unit = config.unit) {
    return format.format(displayedDegrees(value, unit)) + " " + unitLabel(unit);
  }

  function statusOf(device) {
    if (device.temperature >= config.thresholdC) return "warn";
    return device.load === 0 ? "idle" : "ok";
  }

  function normalize(value) {
    return value.normalize("NFKC").toLowerCase().replace(/[\u2010-\u2015\u2212]/g, "-").trim();
  }

  function matchesFilter(device) {
    const query = normalize(queryInput.value);
    const haystack = normalize([device.id, device.name, device.area].join(" "));
    const filter = filterControl.value;
    const statusMatch = filter === "all" || filter === statusOf(device);
    const queuedMatch = filter === "queue" && inspectionQueue.has(device.id);
    return haystack.includes(query) && (statusMatch || queuedMatch);
  }

  function compareDevices(first, second) {
    const a = first[sort.key];
    const b = second[sort.key];
    const comparison = sort.key === "id" ? collator.compare(a, b) : a - b;
    return sort.direction === "ascending" ? comparison : -comparison;
  }

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function fillSegments(el, percent, cells, tone) {
    el.style.setProperty("--n", String(cells));
    if (tone) el.dataset.tone = tone;
    else el.removeAttribute("data-tone");
    const lit = Math.round(Math.max(0, Math.min(100, percent)) / 100 * cells);
    if (el.children.length !== cells) {
      el.replaceChildren(...Array.from({ length: cells }, () => document.createElement("i")));
    }
    [...el.children].forEach((cell, i) => cell.classList.toggle("is-on", i < lit));
    el.setAttribute("aria-valuenow", String(Math.round(percent)));
    el.setAttribute("aria-valuetext", Math.round(percent) + "%");
  }

  function statusLabel(tone) {
    const status = knownStatus[tone];
    const marker = element("span", undefined, "we2-dot");
    marker.dataset.state = status.marker;
    marker.setAttribute("aria-hidden", "true");
    return [marker, element("span", status.label)];
  }

  function deviceRow(device) {
    const tone = statusOf(device);
    const row = element("tr");
    const button = element("button", undefined, "we2-work-open");
    button.type = "button";
    button.dataset.device = device.id;
    button.setAttribute("aria-pressed", String(device.id === selectedId));
    const queued = inspectionQueue.has(device.id) ? " · 待巡检" : "";
    const badge = element("span", device.id, "we2-code-badge");
    if (tone === "warn") badge.dataset.tone = "signal";
    button.append(element("strong", device.name), badge, element("small", device.area + queued));
    row.insertCell().append(button);

    const status = element("span", undefined, "we2-work-state");
    status.dataset.tone = tone;
    status.append(...statusLabel(tone));
    row.insertCell().append(status);

    const loadWrap = element("span", undefined, "we2-work-load-cell");
    const miniSeg = element("span", undefined, "we2-seg");
    miniSeg.dataset.size = "s";
    miniSeg.setAttribute("aria-hidden", "true");
    fillSegments(miniSeg, device.load, 8, tone === "warn" ? "signal" : device.load > 0 ? "ueg" : "");
    loadWrap.append(element("span", device.load + "%", "we2-num"), miniSeg);
    row.insertCell().append(loadWrap);

    const temperature = element("span", degreesText(device.temperature), "we2-num we2-work-temp-cell");
    temperature.dataset.tone = tone;
    row.insertCell().append(temperature);
    return row;
  }

  function renderTable() {
    const visible = devices.filter(matchesFilter).sort(compareDevices);
    activeDevice = visible.find((device) => device.id === selectedId) ?? visible[0];
    if (activeDevice) selectedId = activeDevice.id;

    const rows = visible.map(deviceRow);
    if (!rows.length) {
      const empty = element("td", "没有匹配设备。可清除筛选或更换搜索词。", "we2-work-blank");
      empty.colSpan = 4;
      const row = element("tr");
      row.append(empty);
      rows.push(row);
    }
    tableRows.replaceChildren(...rows);
    const countText = visible.length + " / " + devices.length + " 项";
    const resultCount = byId("query-count");
    if (resultCount.textContent !== countText) resultCount.textContent = countText;

    for (const button of sortButtons) {
      const cell = button.closest("th");
      const arrow = button.querySelector("span");
      if (button.dataset.sort === sort.key) {
        cell.setAttribute("aria-sort", sort.direction);
        arrow.textContent = sort.direction === "ascending" ? "↑" : "↓";
      } else {
        cell.removeAttribute("aria-sort");
        arrow.textContent = "↕";
      }
    }
  }

  function selectDevice(id) {
    selectedId = id;
    activeDevice = devices.find((device) => device.id === id);
    for (const button of tableRows.querySelectorAll("button[data-device]")) {
      button.setAttribute("aria-pressed", String(button.dataset.device === id));
    }
    renderObservation();
  }

  function drawTrend() {
    if (!activeDevice || observation.hidden) return;
    const { width, height } = canvas.getBoundingClientRect();
    const ctx = canvas.getContext("2d");
    if (!ctx || width < 1 || height < 1) return;
    const ratio = Math.min(devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);

    const values = historyShape.map((point) => activeDevice.temperature + point * activeDevice.rise);
    const threshold = config.thresholdC;
    const min = Math.floor(Math.min(...values, threshold) / 5) * 5 - 5;
    const max = Math.ceil(Math.max(...values, threshold) / 5) * 5 + 5;
    const plot = { left: 42, top: 20, right: width - 10, bottom: height - 24 };
    const y = (value) => plot.bottom - (value - min) / (max - min) * (plot.bottom - plot.top);
    const x = (point) => plot.left + point / (values.length - 1) * (plot.right - plot.left);
    const style = getComputedStyle(workbench);
    const color = (name) => style.getPropertyValue(name).trim();
    const bg = color("--we2-void");
    const grid = color("--we2-line-1");
    const rule = color("--we2-line-2");
    const signal = color("--we2-signal");
    const ueg = color("--we2-ueg");
    const ink = color("--we2-dim");
    const hi = color("--we2-ink");

    function drawLine(points, stroke, lineWidth) {
      ctx.beginPath();
      for (const [index, point] of points.entries()) {
        if (index) ctx.lineTo(...point);
        else ctx.moveTo(...point);
      }
      ctx.lineWidth = lineWidth;
      ctx.strokeStyle = stroke;
      ctx.stroke();
    }

    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, width, height);
    ctx.font = "11px " + color("--we2-font-mono");
    ctx.textBaseline = "middle";
    ctx.textAlign = "right";
    ctx.fillStyle = ink;
    ctx.fillText(unitLabel(), plot.left - 8, 9);

    for (const axisValue of [min, (min + max) / 2, max]) {
      const axisY = y(axisValue);
      drawLine([[plot.left, axisY], [plot.right, axisY]], grid, 1);
      ctx.fillStyle = ink;
      ctx.fillText(format.format(displayedDegrees(axisValue)), plot.left - 8, axisY);
    }
    for (const [index, label] of [[0, "09:02"], [5, "09:17"], [10, "09:32"]]) {
      const axisX = x(index);
      drawLine([[axisX, plot.top], [axisX, plot.bottom]], grid, 1);
      ctx.fillStyle = ink;
      ctx.textAlign = index === 0 ? "left" : index === 10 ? "right" : "center";
      ctx.fillText(label, axisX, height - 10);
    }
    drawLine([[plot.left, plot.top], [plot.left, plot.bottom], [plot.right, plot.bottom]], rule, 1);

    const thresholdY = y(threshold);
    ctx.setLineDash([4, 4]);
    drawLine([[plot.left, thresholdY], [plot.right, thresholdY]], signal, 1.2);
    ctx.setLineDash([]);
    ctx.fillStyle = signal;
    ctx.textAlign = "right";
    ctx.fillText("LIMIT " + format.format(displayedDegrees(threshold)), plot.right - 2, Math.max(plot.top + 8, thresholdY - 8));

    const pts = values.map((value, index) => [x(index), y(value)]);
    drawLine(pts, ueg, 1.8);
    ctx.fillStyle = ueg;
    for (let i = 0; i < pts.length - 1; i += 2) {
      ctx.fillRect(pts[i][0] - 1.5, pts[i][1] - 1.5, 3, 3);
    }
    const lastPointY = y(values.at(-1));
    ctx.fillStyle = statusOf(activeDevice) === "warn" ? signal : hi;
    ctx.fillRect(plot.right - 3, lastPointY - 3, 6, 6);
  }

  function renderObservation() {
    observation.hidden = !activeDevice;
    byId("observation-empty").hidden = Boolean(activeDevice);
    byId("observed-id").textContent = activeDevice?.id ?? "—";
    if (!activeDevice) return;

    const tone = statusOf(activeDevice);
    const observedState = byId("observed-state");
    const temperature = byId("observed-temperature");
    const queued = inspectionQueue.has(activeDevice.id);
    byId("observed-name").textContent = activeDevice.name;
    observedState.dataset.tone = tone;
    observedState.replaceChildren(...statusLabel(tone));
    temperature.dataset.tone = tone;
    temperature.replaceChildren(
      element("span", format.format(displayedDegrees(activeDevice.temperature))),
      " ",
      element("small", unitLabel())
    );
    const loadBar = byId("observed-load");
    fillSegments(loadBar, activeDevice.load, 20, tone === "warn" ? "signal" : activeDevice.load > 0 ? "ueg" : "");
    byId("observed-load-value").value = activeDevice.load + "%";
    byId("observed-load-value").textContent = activeDevice.load + "%";
    inspectionButton.textContent = queued ? "移出巡检队列" : "加入巡检队列";
    byId("inspection-state").textContent = queued ? "巡检队列：待巡检" : "巡检队列：未加入";
    const history = historyShape.map((point) => activeDevice.temperature + point * activeDevice.rise);
    const low = format.format(displayedDegrees(Math.min(...history)));
    const high = degreesText(Math.max(...history));
    byId("work-trend-caption").textContent = "区间 " + low + "–" + high + " · 虚线为预警阈值";
    drawTrend();
  }

  function renderWorkbench() {
    const thermalWarnings = devices.filter((device) => statusOf(device) === "warn").length;
    byId("unit-count").textContent = devices.length;
    byId("hot-count").textContent = thermalWarnings;
    byId("hot-count").dataset.alert = String(thermalWarnings > 0);
    byId("queue-count").textContent = inspectionQueue.size;
    byId("limit-summary").textContent = "预警阈值 " + degreesText(config.thresholdC);
    byId("applied-unit").textContent = (config.unit === "f" ? "华氏度 " : "摄氏度 ") + unitLabel();
    byId("applied-limit").textContent = degreesText(config.thresholdC);
    renderTable();
    renderObservation();
  }

  function feedback(message, origin) {
    toastOrigin = origin;
    byId("work-toast-text").replaceChildren(element("span", message));
    toast.hidden = false;
    const persistent = byId("action-feedback");
    persistent.textContent = message;
    persistent.dataset.tone = "ok";
    byId("work-announcement").textContent = message;
  }

  function clearError() {
    thresholdInput.removeAttribute("aria-invalid");
    limitError.hidden = true;
    limitError.textContent = "";
  }

  function setDraftLimits(temperatureC) {
    const min = displayedDegrees(minimumC, draftUnit);
    const max = displayedDegrees(maximumC, draftUnit);
    thresholdInput.min = min;
    thresholdInput.max = max;
    thresholdInput.value = Number.isFinite(temperatureC) ? displayedDegrees(temperatureC, draftUnit).toFixed(1).replace(/\.0$/, "") : "";
    byId("settings-unit").textContent = unitLabel(draftUnit);
    byId("limit-hint").textContent = "允许范围 " + min + "–" + max + " " + unitLabel(draftUnit) + "。达到或超过此值时显示温度偏高。";
    clearError();
  }

  function resetDraft() {
    draftUnit = config.unit;
    settingsForm.elements.units.value = config.unit;
    setDraftLimits(config.thresholdC);
  }

  activateTabs(workbench.querySelector(".we2-work-tabs"));
  new ResizeObserver(drawTrend).observe(canvas.parentElement);

  function refreshResults() {
    renderTable();
    renderObservation();
  }

  queryInput.addEventListener("input", refreshResults);
  filterControl.addEventListener("change", refreshResults);
  byId("work-reset").addEventListener("click", () => {
    queryInput.value = "";
    filterControl.value = "all";
    refreshResults();
    queryInput.focus();
  });
  tableRows.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-device]");
    if (button) selectDevice(button.dataset.device);
  });
  sortButtons.forEach((button) => button.addEventListener("click", () => {
    const key = button.dataset.sort;
    const reversed = sort.key === key && sort.direction === "ascending";
    sort.key = key;
    sort.direction = reversed ? "descending" : "ascending";
    refreshResults();
  }));

  settingsForm.addEventListener("change", (event) => {
    if (event.target.name !== "units") return;
    const formerValueC = canonicalDegrees(thresholdInput.valueAsNumber, draftUnit);
    draftUnit = event.target.value;
    setDraftLimits(formerValueC);
  });
  thresholdInput.addEventListener("input", clearError);
  byId("discard-settings").addEventListener("click", resetDraft);
  settingsForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const raw = thresholdInput.valueAsNumber;
    if (!thresholdInput.validity.valid) {
      thresholdInput.setAttribute("aria-invalid", "true");
      const hint = "请输入 " + thresholdInput.min + "–" + thresholdInput.max + " " + unitLabel(draftUnit) + " 的数值，最多一位小数。";
      limitError.replaceChildren(element("span", hint));
      limitError.hidden = false;
      thresholdInput.focus();
      return;
    }
    config.unit = draftUnit;
    config.thresholdC = canonicalDegrees(raw, draftUnit);
    renderWorkbench();
    feedback("已应用预警阈值 " + degreesText(config.thresholdC), event.submitter ?? byId("save-settings"));
  });

  inspectionButton.addEventListener("click", () => {
    if (!activeDevice) return;
    const removing = inspectionQueue.has(activeDevice.id);
    pendingInspection = { device: activeDevice, removing };
    const action = removing ? "移出巡检队列" : "加入巡检队列";
    byId("inspection-title").textContent = "确认" + action;
    byId("inspection-description").textContent = activeDevice.name + "（" + activeDevice.id + "）将" + action + "。此操作仅修改本次模拟的巡检记录。";
    byId("inspection-confirm").textContent = removing ? "确认移出" : "确认加入";
    inspectionDialog.returnValue = "";
    inspectionDialog.showModal();
  });
  inspectionDialog.addEventListener("close", () => {
    const pending = pendingInspection;
    pendingInspection = undefined;
    if (inspectionDialog.returnValue !== "confirm" || !pending) return;
    const { device, removing } = pending;
    if (removing) inspectionQueue.delete(device.id);
    else inspectionQueue.add(device.id);
    renderWorkbench();
    const origin = activeDevice ? inspectionButton : filterControl;
    if (!activeDevice) origin.focus();
    feedback(device.name + (removing ? "已移出巡检队列" : "已加入巡检队列"), origin);
  });
  byId("work-toast-close").addEventListener("click", () => {
    toast.hidden = true;
    const originVisible = toastOrigin && !toastOrigin.closest("[hidden]");
    if (originVisible) toastOrigin.focus();
    else workbench.querySelector('.we2-work-tab[aria-selected="true"]').focus();
  });

  resetDraft();
  renderWorkbench();
  document.documentElement.dataset.ready = "true";
})();

"use strict";

(() => {
  const app = document.querySelector(".app");
  const header = document.querySelector(".topbar");
  if (!app || !header || document.getElementById("appMainNavigation")) return;

  const INDEXES = ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX", "BANKEX"];
  const COVERAGE = {
    NIFTY: "coverageNiftyPrice",
    BANKNIFTY: "coverageBankniftyPrice",
    FINNIFTY: "coverageFinniftyPrice",
    MIDCPNIFTY: "coverageMidcpniftyPrice",
    SENSEX: "coverageSensexPrice",
    BANKEX: "coverageBankexPrice"
  };
  const THEME_KEY = "ai-trade-by-darshan-dashboard-theme-v1";
  const SIGNAL_NOTIFICATIONS_KEY = "ai-trade-by-darshan-signal-notifications-v1";
  const SIGNAL_UNREAD_KEY = "ai-trade-by-darshan-signal-unread-v1";
  const SIGNAL_SEEN_EXITS_KEY = "ai-trade-by-darshan-signal-seen-exits-v1";
  const dashboardCardNodes = new Map();
  const dashboardLiveSparklineHistory = new Map();
  let previousDayLevelsSignature = "";
  let liveSignalCardsSignature = "";
  const byId = id => document.getElementById(id);
  const money = value => {
    const number = Number(value);
    return Number.isFinite(number) && number > 0
      ? number.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      : "--";
  };
  const moneyRupees = value => {
    if (value == null) return "--";
    const number = Number(value);
    if (!Number.isFinite(number)) return "--";
    return (number < 0 ? "-₹" : "₹") +
      Math.abs(number).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  };
  const isPositive = value => Number.isFinite(Number(value)) && Number(value) > 0;

  const nav = document.createElement("nav");
  nav.id = "appMainNavigation";
  nav.className = "app-main-navigation";
  nav.setAttribute("aria-label", "Main navigation");
  nav.innerHTML =
    '<button type="button" class="app-nav-tab active" data-view="dashboard">⌂ <span>Dashboard</span></button>' +
    '<button type="button" class="app-nav-tab" data-view="signals">◉ <span>Live Signals</span><span class="dashboard-unread-badge" id="liveSignalUnreadBadge" hidden>0</span></button>' +
    '<button type="button" class="app-nav-tab" data-view="orders">▣ <span>Orders</span></button>' +
    '<button type="button" class="app-nav-tab" data-view="paper">₹ <span>Paper Trading</span></button>' +
    '<button type="button" class="app-nav-tab" data-view="history">◷ <span>History</span></button>';
  header.insertAdjacentElement("afterend", nav);

  const headerActions = document.createElement("div");
  headerActions.className = "app-header-actions";
  const themeButton = document.createElement("button");
  themeButton.type = "button";
  themeButton.id = "dashboardThemeBtn";
  themeButton.className = "dashboard-icon-btn";
  themeButton.title = "Switch light / dark mode";
  themeButton.setAttribute("aria-label", "Switch theme");
  const notificationButton = byId("notifyBtn");
  const simulatorButton = byId("settingsBtn");
  const headerMode = byId("headerMode");
  const headerSettingsButton = document.createElement("button");
  headerSettingsButton.type = "button";
  headerSettingsButton.id = "dashboardSettingsBtn";
  headerSettingsButton.className = "dashboard-icon-btn dashboard-settings";
  headerSettingsButton.title = "Settings";
  headerSettingsButton.setAttribute("aria-label", "Open settings");
  headerSettingsButton.innerHTML = '<svg class="dashboard-settings-svg" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 8.2a3.8 3.8 0 1 0 0 7.6 3.8 3.8 0 0 0 0-7.6Z"/><path d="m19.4 13.5 1.1.9-1.1 1.9-1.4-.5a7.7 7.7 0 0 1-1.5.9l-.2 1.5h-2.2l-.4-1.4a7.7 7.7 0 0 1-1.7 0l-.8 1.2-1.9-1.1.5-1.4a7.7 7.7 0 0 1-.9-1.5l-1.5-.2v-2.2l1.4-.4a7.7 7.7 0 0 1 0-1.7L7.6 8.8l1.1-1.9 1.4.5a7.7 7.7 0 0 1 1.5-.9l.2-1.5H14l.4 1.4a7.7 7.7 0 0 1 1.7 0l.8-1.2 1.9 1.1-.5 1.4a7.7 7.7 0 0 1 .9 1.5l1.5.2v2.2l-1.4.4a7.7 7.7 0 0 1 0 1.5Z"/></svg>';
  if (notificationButton) {
    notificationButton.className = "dashboard-icon-btn dashboard-bell";
    notificationButton.title = "Enable or disable browser notifications";
    notificationButton.setAttribute("aria-label", "Browser notification alerts");
    notificationButton.innerHTML = '<svg class="dashboard-bell-svg" viewBox="0 0 24 24" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9"/><path d="M10 21h4"/></svg><span class="dashboard-alert-state" id="alertState">OFF</span>';
    headerActions.appendChild(notificationButton);
  }
  headerActions.appendChild(themeButton);
  headerActions.appendChild(headerSettingsButton);
  if (headerMode) {
    headerMode.classList.add("dashboard-header-mode");
    headerActions.appendChild(headerMode);
  }
  if (simulatorButton) {
    simulatorButton.classList.remove("settings");
    simulatorButton.classList.add("dashboard-pause-demo-btn");
    simulatorButton.textContent = "Ⅱ";
    simulatorButton.title = "Pause demo simulator";
    simulatorButton.setAttribute("aria-label", "Pause demo simulator");
    const modeButtons = document.querySelector(".mode-panel .mode-buttons");
    if (modeButtons) modeButtons.appendChild(simulatorButton);
    const syncSimulatorButton = () => {
      const isPaused = simulatorButton.textContent.trim() === "▶";
      const isLive = /LIVE/i.test(headerMode?.textContent || "");
      const glyph = isPaused ? "▶" : "Ⅱ";
      if (simulatorButton.textContent.trim() !== glyph) simulatorButton.textContent = glyph;
      simulatorButton.disabled = isLive;
      simulatorButton.title = isLive ? "Demo pause is unavailable in live mode" :
        isPaused ? "Resume demo simulator" : "Pause demo simulator";
      simulatorButton.setAttribute("aria-label", simulatorButton.title);
    };
    syncSimulatorButton();
    if (typeof MutationObserver === "function") {
      new MutationObserver(syncSimulatorButton).observe(simulatorButton, {
        childList: true, characterData: true, subtree: true
      });
      if (headerMode) new MutationObserver(syncSimulatorButton).observe(headerMode, {
        childList: true, characterData: true, subtree: true
      });
    }
  }
  header.appendChild(headerActions);
  // The bell opens the in-app notification inbox; browser permission is managed separately.
  const notificationBell = byId("notifyBtn");
  if (notificationBell) {
    const cleanBell = notificationBell.cloneNode(true);
    cleanBell.title = "Open signal notifications";
    cleanBell.setAttribute("aria-label", "Open signal notifications");
    notificationBell.replaceWith(cleanBell);
    cleanBell.addEventListener("click", openSignalNotificationCenter);
  }

  const logo = header.querySelector(".logo");
  if (logo) {
    logo.innerHTML = '<svg class="dashboard-market-icon" viewBox="0 0 72 64" role="img" aria-label="Market trend waiting" focusable="false"><path d="M6 55h9V40H6zm16 0h9V29h-9zm16 0h9V19h-9zm16 0h9V9h-9z" fill="currentColor"/><path d="M8 33 26 18l12 7L61 5" fill="none" stroke="currentColor" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/><path d="M49 6h13v13" fill="none" stroke="currentColor" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    logo.style.color = "#8494a8";
  }
  const brandTagline = header.querySelector(".brand p");
  if (brandTagline) brandTagline.textContent = "Smart Analysis • Smart Signals";

  const views = document.createElement("main");
  views.id = "dashboardViews";
  views.className = "dashboard-views";
  views.innerHTML =
    '<section class="dashboard-view" id="view-dashboard" data-view-panel="dashboard">' +
      '<section id="dashboardMarketOverviewContent">' +
        '<div class="dashboard-section-head"><div><h2>Market Overview</h2><p>Six indices • Read-only market signals</p></div><span class="dashboard-preview-tag" id="dashboardPreviewTag">SIX INDEX WATCHLIST</span></div>' +
        '<div class="dashboard-index-list" id="dashboardIndexCards"></div>' +
        '' +
        '<section class="dashboard-previous-levels">' +
          '<div class="dashboard-subheading"><h3>Previous Day High / Low</h3><span>Previous trading session</span></div>' +
          '<div class="dashboard-previous-levels-grid" id="dashboardPreviousDayLevels"></div>' +
        '</section>' +
        '<section class="dashboard-accuracy-panel">' +
          '<div class="dashboard-subheading"><h3>Overall Performance</h3><span>All six indices • Closed paper trades</span></div>' +
          '<div class="dashboard-accuracy-grid">' +
            '<div><small>Profit %</small><strong id="dashboardProfitPct">--</strong></div>' +
            '<div><small>Loss %</small><strong id="dashboardLossPct">--</strong></div>' +
            '<div><small>Overall Accuracy %</small><strong id="dashboardAccuracyPct">--</strong></div>' +
          '</div>' +
        '</section>' +
      '</section>' +
      '<section class="dashboard-validation-panel">' +
        '<div class="dashboard-section-head"><div><h2>Background Signal Validation</h2><p>Six-index readiness • Background scanner diagnostics</p></div><span class="dashboard-preview-tag">VALIDATION</span></div>' +
        '<div id="dashboardDiagnosticsMount"></div>' +
      '</section>' +
      '<section class="dashboard-index-detail" id="dashboardIndexDetail" hidden>' +
        '<div class="dashboard-detail-heading">' +
          '<button type="button" class="dashboard-back-btn" id="dashboardBackToOverview">← MARKET OVERVIEW</button>' +
          '<div><h2 id="dashboardDetailTitle">NIFTY</h2><p>Index chart • Market levels</p></div>' +
        '</div>' +
        '<div id="dashboardModeMount"></div>' +
        '<div id="dashboardInstallMount"></div>' +
        '<div id="dashboardChartMount"></div>' +
        '<div id="dashboardOverviewMount"></div>' +
        '<div id="dashboardOptionMount"></div>' +
      '</section>' +
    '</section>' +
    '<section class="dashboard-view" id="view-signals" data-view-panel="signals" hidden>' +
      '<div class="dashboard-section-head"><div><h2>Live Signals</h2><p>Validated signals only • No broker orders</p></div><span class="dashboard-preview-tag">SIGNAL ONLY</span></div>' +
      '<div id="dashboardSignalStatus" class="dashboard-live-signal-status" role="status" aria-live="polite">WAIT</div>' +
      '<div id="dashboardSignalCards" class="dashboard-live-signal-grid" aria-live="polite"></div>' +
    '</section>' +
    '<section class="dashboard-view" id="view-orders" data-view-panel="orders" hidden>' +
      '<div class="dashboard-section-head"><div><h2>Orders</h2><p>Open orders and completed order history • Paper only</p></div><span class="dashboard-preview-tag dashboard-paper-tag">PAPER ORDERS</span></div>' +
      '<div id="dashboardOrdersEmpty" class="orders-empty-state" role="status" aria-live="polite" hidden>NO ACTIVE ORDERS</div>' +
      '<div id="dashboardOrdersMount"></div>' +
      '<div id="dashboardLegacyOrdersMount"></div>' +
    '</section>' +
    '<section class="dashboard-view" id="view-paper" data-view-panel="paper" hidden>' +
      '<div class="dashboard-section-head"><div><h2>Paper Trading</h2><p>Virtual wallet balance and paper-trade P&amp;L</p></div><span class="dashboard-preview-tag dashboard-paper-tag">VIRTUAL ONLY</span></div>' +
      '<section class="paper-wallet-panel" aria-label="Paper wallet balance">' +
        '<div class="paper-wallet-heading"><div><h3>Paper Wallet</h3><p>Existing virtual starting balance: ₹1,00,000</p></div><span class="paper-wallet-safe">NO REAL MONEY</span></div>' +
        '<div class="paper-wallet-grid">' +
          '<div class="wallet-current"><small>Current Wallet Balance</small><strong id="paperWalletCurrent">₹1,00,000.00</strong></div>' +
          '<div><small>Initial Balance</small><strong id="paperWalletInitial">₹1,00,000.00</strong></div>' +
          '<div><small>Available Balance</small><strong id="paperWalletAvailable">₹1,00,000.00</strong></div>' +
          '<div><small>Invested Amount</small><strong id="paperWalletInvested">₹0.00</strong></div>' +
          '<div><small>Realized P&amp;L</small><strong id="paperWalletRealized">₹0.00</strong></div>' +
          '<div><small>Unrealized P&amp;L</small><strong id="paperWalletUnrealized">₹0.00</strong></div>' +
          '<div class="wallet-total-pnl"><small>Total P&amp;L</small><strong id="paperWalletTotalPnl">₹0.00</strong></div>' +
        '</div>' +
        '<p class="paper-wallet-note">The existing paper model reserves one-lot option premium × official lot size when a paper position opens. New positions are blocked when available balance is insufficient. Brokerage, taxes and slippage are not included.</p>' +
        '<p class="paper-wallet-device-note">Wallet and paper history are stored in this browser on this device for now. Phone and PC balances do not sync yet. No broker orders are placed.</p>' +
      '</section>' +
      '<section class="paper-performance-panel"><div class="dashboard-subheading"><h3>Six-Index Paper Performance</h3><span>Closed and open paper positions</span></div><div id="dashboardMultiIndexMetricsMount"></div></section>' +
      '<section class="paper-performance-panel">' +
        '<div class="dashboard-subheading"><h3>Index-wise Paper Performance</h3><span>All six indices • Closed paper trades</span></div>' +
        '<div class="dashboard-index-performance-wrap">' +
          '<table class="dashboard-index-performance-table">' +
            '<thead><tr><th>INDEX</th><th>CLOSED TRADES</th><th>PROFIT %</th><th>LOSS %</th><th>OVERALL ACCURACY</th><th>NET POINTS*</th><th>WINS • LOSSES</th></tr></thead>' +
            '<tbody id="dashboardIndexPerformanceRows"><tr><td colspan="7">No completed six-index paper trades recorded yet.</td></tr></tbody>' +
          '</table>' +
        '</div>' +
        '<p class="dashboard-index-performance-note">*Net Points are option-premium points per unit. Break-even trades are excluded from Overall Accuracy.</p>' +
      '</section>' +
    '</section>' +
    '<section class="dashboard-view" id="view-history" data-view-panel="history" hidden>' +
      '<div class="dashboard-section-head"><div><h2>History</h2><p>Demo events and recorded app activity</p></div><span class="dashboard-preview-tag">ACTIVITY</span></div>' +
      '<section class="dashboard-signal-history" aria-live="polite"><div class="dashboard-subheading"><h3>COMPLETED SIGNALS</h3><span>Latest first • Select a row for full details</span></div><div id="dashboardSignalHistoryRows" class="dashboard-signal-history-rows"></div></section>' +
      '<div id="dashboardLegacyHistoryMount"></div><div id="dashboardEventHistoryMount"></div>' +
    '</section>';
  nav.insertAdjacentElement("afterend", views);

  const notificationLayer = document.createElement("div");
  notificationLayer.id = "dashboardSignalNotificationLayer";
  notificationLayer.className = "dashboard-signal-notification-layer";
  notificationLayer.hidden = true;
  notificationLayer.innerHTML =
    '<section class="dashboard-signal-notification-dialog" role="dialog" aria-modal="true" aria-labelledby="dashboardNotificationTitle">' +
      '<header class="dashboard-signal-notification-heading"><div><h2 id="dashboardNotificationTitle">Notifications</h2><p>Signal alerts and completed trade updates</p></div><button type="button" id="dashboardNotificationClose" aria-label="Close notifications">×</button></header>' +
      '<div class="dashboard-notification-actions"><span id="dashboardNotificationCount">0 notifications</span><button type="button" id="dashboardEnableBrowserAlerts">Enable browser alerts</button></div>' +
      '<div id="dashboardNotificationList" class="dashboard-notification-list"></div>' +
      '<div id="dashboardNotificationDetail" class="dashboard-notification-detail" hidden><button type="button" id="dashboardNotificationBack" class="dashboard-notification-back">← ALL NOTIFICATIONS</button><div id="dashboardNotificationCard"></div></div>' +
    '</section>';
  document.body.appendChild(notificationLayer);
  const closeSignalNotificationCenter = () => { notificationLayer.hidden = true; };
  function openSignalNotificationCenter() {
    renderSignalNotificationList();
    notificationLayer.hidden = false;
  }
  byId("dashboardNotificationClose")?.addEventListener("click", closeSignalNotificationCenter);
  notificationLayer.addEventListener("click", event => {
    if (event.target === notificationLayer) closeSignalNotificationCenter();
  });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && !notificationLayer.hidden) closeSignalNotificationCenter();
  });
  byId("dashboardNotificationBack")?.addEventListener("click", () => {
    byId("dashboardNotificationDetail").hidden = true;
    byId("dashboardNotificationList").hidden = false;
    renderSignalNotificationList();
  });
  byId("dashboardEnableBrowserAlerts")?.addEventListener("click", async () => {
    const enabled = await window.AITradeEnableBrowserAlerts?.();
    const button = byId("dashboardEnableBrowserAlerts");
    if (button) button.textContent = enabled ? "Browser alerts enabled" : "Browser alerts unavailable";
  });

  const move = (selector, targetId) => {
    const node = typeof selector === "string" ? document.querySelector(selector) : selector;
    const target = byId(targetId);
    if (node && target) target.appendChild(node);
    return node;
  };

  move(".mode-panel", "dashboardModeMount");
  const installButton = byId("installBtn");
  move(installButton?.closest("section") || installButton, "dashboardInstallMount");
  move(".top-grid", "dashboardChartMount");
  move(".chart-panel", "dashboardChartMount");
  const legacySignalPanel = document.querySelector(".signal-row")?.closest(".panel");
  move(legacySignalPanel || ".signal-row", "dashboardRawFeedMount");
  // Keep the option chain outside the chart detail. It is moved into the
  // overlay only while the dedicated Dashboard card action is open.
  const optionChainStorage = document.createElement("div");
  optionChainStorage.id = "dashboardOptionStorageMount";
  optionChainStorage.hidden = true;
  document.body.appendChild(optionChainStorage);
  move("#optionChainPanel", "dashboardOptionStorageMount");
  move("#indicatorLearningPanel", "dashboardOptionMount");

  const optionChainModal = document.createElement("div");
  optionChainModal.id = "dashboardOptionChainModal";
  optionChainModal.className = "dashboard-option-chain-modal";
  optionChainModal.hidden = true;
  optionChainModal.setAttribute("aria-hidden", "true");
  optionChainModal.innerHTML =
    '<div class="dashboard-option-chain-backdrop" data-option-chain-dismiss></div>' +
    '<section class="dashboard-option-chain-dialog" role="dialog" aria-modal="true" aria-labelledby="dashboardOptionChainModalTitle">' +
      '<header class="dashboard-option-chain-modal-head">' +
        '<div><small>OPTION CHAIN • READ ONLY</small><h2 id="dashboardOptionChainModalTitle">NIFTY OPTION CHAIN</h2></div>' +
        '<button type="button" class="dashboard-option-chain-close" id="dashboardOptionChainClose" aria-label="Close option chain">×</button>' +
      '</header>' +
      '<div id="dashboardOptionChainModalBody"></div>' +
    '</section>';
  document.body.appendChild(optionChainModal);
  let lastOptionChainTrigger = null;
  move(".overview", "dashboardOverviewMount");
  move("#multiIndexPaperPanel", "dashboardOrdersMount");
  move("#paperJournalPanel", "dashboardLegacyOrdersMount");
  move(".history-panel", "dashboardEventHistoryMount");

  const multiIndexMetrics = byId("multiIndexPaperOpenCount")?.parentElement?.parentElement;
  if (multiIndexMetrics) {
    multiIndexMetrics.classList.add("paper-performance-grid");
    byId("dashboardMultiIndexMetricsMount")?.appendChild(multiIndexMetrics);
  }

  const diagnostics = document.createElement("div");
  diagnostics.className = "dashboard-diagnostics-stack";
  const diagnosticsDetails = document.createElement("details");
  diagnosticsDetails.className = "dashboard-diagnostics-subdetails";
  diagnosticsDetails.innerHTML = '<summary>Raw feed status</summary><div id="dashboardRawFeedMount"></div>';
  const demoDetails = document.createElement("details");
  demoDetails.className = "dashboard-diagnostics-subdetails";
  demoDetails.innerHTML = '<summary>Demo test controls</summary><div id="dashboardDemoControlsMount"></div>';
  diagnostics.append(diagnosticsDetails, demoDetails);
  byId("dashboardDiagnosticsMount").appendChild(diagnostics);
  move("#darshanServerPanel", "dashboardRawFeedMount");
  move(".demo-status-strip", "dashboardRawFeedMount");
  move("#feedDiagnostics", "dashboardRawFeedMount");
  move("#indexBoard", "dashboardRawFeedMount");
  move("#multiIndexScannerPanel", "dashboardDiagnosticsMount");
  move("#backgroundSignalPanel", "dashboardDiagnosticsMount");
  window.MultiIndexScanner?.renderLatest?.();
  move(".test-panel", "dashboardDemoControlsMount");

  const paperPanel = byId("multiIndexPaperPanel");
  if (paperPanel) {
    const panelTitle = paperPanel.querySelector("h2");
    if (panelTitle) panelTitle.textContent = "OPEN & COMPLETED PAPER ORDERS";

    const activeHeading = [...paperPanel.querySelectorAll("h3")]
      .find(node => /ACTIVE POSITIONS/i.test(node.textContent));
    if (activeHeading) {
      const tableWrapper = activeHeading.nextElementSibling;
      const activeBlock = document.createElement("section");
      activeBlock.className = "dashboard-active-orders-block";
      activeBlock.append(activeHeading);
      if (tableWrapper) activeBlock.appendChild(tableWrapper);
      paperPanel.insertBefore(activeBlock, paperPanel.querySelector("h3"));
    }

    const journalHeading = [...paperPanel.querySelectorAll("h3")]
      .find(node => /MULTI-INDEX PAPER JOURNAL/i.test(node.textContent));
    if (journalHeading) {
      journalHeading.textContent = "COMPLETED ORDERS • SIX INDEX";
      const tableWrapper = journalHeading.nextElementSibling;
      const historyTable = tableWrapper?.querySelector("table");
      historyTable?.classList.add("orders-hide-pnl");
      const statusHeader = historyTable?.querySelector("thead th:nth-child(4)");
      if (statusHeader) statusHeader.textContent = "COMPLETED STATUS";
      const note = tableWrapper?.nextElementSibling;
      if (note) note.textContent =
        "Paper orders only. Profit and loss summaries are shown separately on the Paper Trading page. No broker orders are placed.";
      const historyBlock = document.createElement("section");
      historyBlock.className = "dashboard-completed-orders-block";
      historyBlock.append(journalHeading);
      if (tableWrapper) historyBlock.appendChild(tableWrapper);
      if (note) historyBlock.appendChild(note);
      paperPanel.appendChild(historyBlock);
    }
  }

  const legacyOrderPanel = byId("paperJournalPanel");
  if (legacyOrderPanel) {
    const title = legacyOrderPanel.querySelector("h2");
    if (title) title.textContent = "COMPLETED ORDERS • NIFTY";
    const status = legacyOrderPanel.querySelector("strong");
    if (status) status.textContent = "LOCAL DEVICE HISTORY • PAPER ONLY";
    const legacyTable = byId("paperJournalRows")?.closest("table");
    legacyTable?.classList.add("orders-hide-pnl");
    const statusHeader = legacyTable?.querySelector("thead th:nth-child(4)");
    if (statusHeader) statusHeader.textContent = "COMPLETED STATUS";
    const note = legacyOrderPanel.querySelector("p");
    if (note) note.textContent =
      "Archived NIFTY legacy paper records saved in this browser. Index-wise performance is summarized on the Paper Trading page. No real broker orders.";
  }

  const indexBoard = byId("indexBoard");
  if (indexBoard) {
    indexBoard.classList.add("dashboard-internal-compat");
    indexBoard.setAttribute("aria-hidden", "true");
  }

  if (notificationButton) {
    notificationButton.innerHTML = '<svg class="dashboard-bell-svg" viewBox="0 0 24 24" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9"/><path d="M10 21h4"/></svg><span class="dashboard-alert-state" id="alertState">OFF</span>';
    const stateLabel = byId("alertState");
    if (stateLabel) stateLabel.setAttribute("aria-hidden", "true");
  }

  function applyTheme(theme) {
    const dark = theme === "dark";
    document.body.classList.toggle("ui-dark", dark);
    document.body.classList.toggle("ui-light", !dark);
    themeButton.textContent = dark ? "☀" : "☾";
    themeButton.title = dark ? "Switch to light mode" : "Switch to dark mode";
    themeButton.setAttribute("aria-label", dark ? "Switch to light mode" : "Switch to dark mode");
    const themeMeta = document.querySelector('meta[name="theme-color"]');
    if (themeMeta) themeMeta.content = dark ? "#080e1c" : "#f2f6fc";
    try { localStorage.setItem(THEME_KEY, dark ? "dark" : "light"); } catch (_) {}
  }
  let savedTheme = "light";
  try { savedTheme = localStorage.getItem(THEME_KEY) === "dark" ? "dark" : "light"; } catch (_) {}
  applyTheme(savedTheme);
  themeButton.addEventListener("click", () => {
    applyTheme(document.body.classList.contains("ui-dark") ? "light" : "dark");
    syncSettingsDialog();
  });

  const settingsLayer = document.createElement("div");
  settingsLayer.id = "dashboardSettingsLayer";
  settingsLayer.className = "dashboard-settings-layer";
  settingsLayer.hidden = true;
  settingsLayer.innerHTML =
    '<section class="dashboard-settings-dialog" role="dialog" aria-modal="true" aria-labelledby="dashboardSettingsTitle" tabindex="-1">' +
      '<header class="dashboard-settings-heading"><div><h2 id="dashboardSettingsTitle">Settings</h2><p>AI TRADE BY DARSHAN</p></div><button type="button" id="dashboardSettingsClose" aria-label="Close settings">×</button></header>' +
      '<section class="dashboard-settings-section"><h3>Appearance</h3><div class="dashboard-settings-theme"><button type="button" data-dashboard-theme="light">Light Mode</button><button type="button" data-dashboard-theme="dark">Dark Mode</button></div><p>Light Mode is the default. Your choice is saved on this device.</p></section>' +
      '<section class="dashboard-settings-section"><h3>Notifications</h3><strong id="dashboardSettingsAlertState">Checking…</strong><p>Use the bell in the header to enable or disable browser alerts. Alerts work while the dashboard is running; app-closed push alerts are not configured.</p></section>' +
      '<section class="dashboard-settings-section"><h3>Market data and signals</h3><p>Read-only signal display • No broker orders or real-money transactions.</p></section>' +
      '<section class="dashboard-settings-section"><h3>Paper wallet storage</h3><p id="dashboardSettingsWalletNote">The ₹1,00,000 virtual wallet and paper history are stored in this browser on this device. They do not sync between your phone and PC yet.</p></section>' +
      '<div class="dashboard-settings-footer"><button type="button" id="dashboardSettingsDone">Done</button></div>' +
    '</section>';
  document.body.appendChild(settingsLayer);

  const settingsDialog = settingsLayer.querySelector(".dashboard-settings-dialog");
  const closeSettings = () => {
    settingsLayer.hidden = true;
    headerSettingsButton.focus();
  };
  function syncSettingsDialog() {
    const alertState = byId("alertState")?.textContent?.trim() || "NOT AVAILABLE";
    const alertNode = byId("dashboardSettingsAlertState");
    if (alertNode) alertNode.textContent = alertState;
    const dark = document.body.classList.contains("ui-dark");
    for (const button of settingsLayer.querySelectorAll("[data-dashboard-theme]")) {
      const selected = button.dataset.dashboardTheme === (dark ? "dark" : "light");
      button.classList.toggle("active", selected);
      button.setAttribute("aria-pressed", String(selected));
    }
  }
  headerSettingsButton.addEventListener("click", () => {
    syncSettingsDialog();
    settingsLayer.hidden = false;
    byId("dashboardSettingsClose")?.focus();
  });
  settingsLayer.addEventListener("click", event => {
    if (event.target === settingsLayer || event.target.closest("[data-settings-dismiss]") ||
        event.target.id === "dashboardSettingsClose" || event.target.id === "dashboardSettingsDone") {
      closeSettings();
      return;
    }
    const themeChoice = event.target.closest("[data-dashboard-theme]");
    if (themeChoice) {
      applyTheme(themeChoice.dataset.dashboardTheme);
      syncSettingsDialog();
    }
  });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && !settingsLayer.hidden) closeSettings();
  });

  function showMarketOverview() {
    const overview = byId("dashboardMarketOverviewContent");
    const detail = byId("dashboardIndexDetail");
    if (overview) overview.hidden = false;
    if (detail) detail.hidden = true;
  }

  function openIndexDetail(index) {
    closeOptionChain();
    const selector = byId("indexSelect");
    if (selector && INDEXES.includes(index)) {
      selector.value = index;
      selector.dispatchEvent(new Event("change", { bubbles: true }));
    }
    activateView("dashboard");
    byId("dashboardMarketOverviewContent").hidden = true;
    byId("dashboardIndexDetail").hidden = false;
    byId("dashboardDetailTitle").textContent = index + " CHART";
    try { localStorage.setItem("ai-trade-by-darshan-last-view", "dashboard"); } catch (_) {}
    requestAnimationFrame(() => {
      window.dispatchEvent(new Event("resize"));
      byId("dashboardIndexDetail")?.scrollIntoView({ behavior: "auto", block: "start" });
    });
  }

  function signalHistoryExitOutcome(reasonValue) {
    const reason = String(reasonValue || "").toUpperCase();
    if (reason === "EARLY_EXIT" || reason === "UNDERLYING_STOP_LOSS") return "EARLY EXIT";
    if (reason === "TARGET" || reason === "UNDERLYING_TARGET") return "TARGET HIT";
    if (reason === "STOP_LOSS") return "SL HIT";
    return reason.replaceAll("_", " ") || "EXIT RECORDED";
  }

  function makeSignalDetailCard(item, isNotification = false) {
    const card = document.createElement("article");
    card.className = "dashboard-signal-history-card";
    const reason = String(item.reason || item.exitReason || "").toUpperCase();
    const outcome = item.outcome || (reason ? signalHistoryExitOutcome(reason) : "SIGNAL ACTIVE");
    const early = outcome.includes("EARLY EXIT");
    const stopLoss = outcome === "SL HIT";
    const pnlValue = item.grossPnl == null ? Number(item.points) : Number(item.grossPnl);
    if (Number.isFinite(pnlValue)) card.classList.add(pnlValue > 0 ? "is-profit" : pnlValue < 0 ? "is-loss" : "is-breakeven");
    const pnlText = item.resultText || (Number.isFinite(pnlValue)
      ? (item.grossPnl == null
        ? (pnlValue > 0 ? "+" : pnlValue < 0 ? "-" : "") + Math.abs(pnlValue).toFixed(2) + " pts"
        : (pnlValue > 0 ? "+₹" : pnlValue < 0 ? "-₹" : "₹") +
          Math.abs(pnlValue).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " gross P&L")
      : "--");
    const dateTime = value => {
      const stamp = Date.parse(value || "");
      return Number.isFinite(stamp)
        ? new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" }).format(new Date(stamp))
        : "--";
    };
    const premium = value => Number.isFinite(Number(value)) && Number(value) > 0
      ? "₹" + Number(value).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      : "--";
    const level = value => Number.isFinite(Number(value)) && Number(value) > 0
      ? Number(value).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      : "--";
    const makeField = (label, value) => {
      const field = document.createElement("div");
      field.className = "dashboard-signal-history-field";
      const caption = document.createElement("small");
      caption.textContent = label;
      const amount = document.createElement("strong");
      amount.textContent = value == null || value === "" ? "--" : String(value);
      field.append(caption, amount);
      return field;
    };
    const heading = document.createElement("div");
    heading.className = "dashboard-signal-history-card-head";
    const name = document.createElement("strong");
    name.textContent = (item.title || ("BUY " + String(item.optionType || item.side || "--"))) + " • " +
      String(item.index || "--") + " • " + (item.symbol || item.strikePrice || "CONTRACT");
    const status = document.createElement("span");
    status.className = "dashboard-signal-history-status" + (pnlValue < 0 || stopLoss ? " is-loss" : pnlValue > 0 ? " is-profit" : early ? " is-early" : " is-result");
    status.textContent = outcome;
    heading.append(name, status);
    const meta = document.createElement("p");
    meta.className = "dashboard-signal-history-meta";
    meta.textContent = "Expiry: " + (item.expiry || "--") + " • Entry: " + dateTime(item.entryTime) +
      " • Exit: " + dateTime(item.exitTime);
    const fields = document.createElement("div");
    fields.className = "dashboard-signal-history-fields";
    fields.append(
      makeField("ENTRY PREMIUM", premium(item.entryPremium)),
      makeField(item.entryLabel || "TARGET", item.targetPremium == null ? "--" : (item.levelType === "SPOT" ? level(item.targetPremium) : premium(item.targetPremium))),
      makeField(item.stopLossLabel || "STOP LOSS", item.stopLossPremium == null ? "--" : (item.levelType === "SPOT" ? level(item.stopLossPremium) : premium(item.stopLossPremium))),
      makeField("ACTUAL EXIT", premium(item.exitPremium)),
      makeField("EXIT REASON", item.exitPremium == null ? "--" : (item.exitLabel || outcome)),
      makeField("RESULT", item.exitPremium == null ? "--" : pnlText)
    );
    card.append(heading, meta, fields);
    return card;
  }

  function readSignalNotifications() {
    try {
      const value = JSON.parse(localStorage.getItem(SIGNAL_NOTIFICATIONS_KEY) || "[]");
      return Array.isArray(value) ? value : [];
    } catch (_) { return []; }
  }
  function saveSignalNotifications(items) {
    try { localStorage.setItem(SIGNAL_NOTIFICATIONS_KEY, JSON.stringify(items.slice(0, 200))); } catch (_) {}
  }
  function readSignalUnread() {
    try {
      const value = JSON.parse(localStorage.getItem(SIGNAL_UNREAD_KEY) || "[]");
      return Array.isArray(value) ? value : [];
    } catch (_) { return []; }
  }
  function updateSignalUnreadBadge() {
    const count = readSignalUnread().length;
    const badge = byId("liveSignalUnreadBadge");
    if (badge) {
      badge.textContent = String(count);
      badge.hidden = count === 0;
    }
  }
  function markLiveSignalsRead() {
    try { localStorage.setItem(SIGNAL_UNREAD_KEY, "[]"); } catch (_) {}
    updateSignalUnreadBadge();
  }
  function addSignalNotification(id, type, snapshot, title, body) {
    const items = readSignalNotifications();
    if (items.some(item => item.id === id)) return;
    const entry = { id, type, snapshot, title, body, createdAt: new Date().toISOString() };
    items.unshift(entry);
    saveSignalNotifications(items);
    if (type === "SIGNAL" && byId("view-signals")?.hidden) {
      const unread = readSignalUnread();
      if (!unread.includes(id)) {
        unread.push(id);
        try { localStorage.setItem(SIGNAL_UNREAD_KEY, JSON.stringify(unread)); } catch (_) {}
      }
    }
    updateSignalUnreadBadge();
    window.AITradeSendMarketNotification?.(title, body, "signal-" + id);
    if (!notificationLayer.hidden) renderSignalNotificationList();
  }
  function notificationTime(value) {
    const stamp = Date.parse(value || "");
    return Number.isFinite(stamp)
      ? new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", day: "2-digit", month: "short" }).format(new Date(stamp))
      : "--";
  }
  function openSignalNotificationDetail(item) {
    byId("dashboardNotificationList").hidden = true;
    const detail = byId("dashboardNotificationDetail");
    const host = byId("dashboardNotificationCard");
    if (!detail || !host) return;
    host.replaceChildren(makeSignalDetailCard(item.snapshot || {}, true));
    detail.hidden = false;
  }
  function renderSignalNotificationList() {
    const host = byId("dashboardNotificationList");
    const count = byId("dashboardNotificationCount");
    if (!host) return;
    const items = readSignalNotifications();
    if (count) count.textContent = items.length + (items.length === 1 ? " notification" : " notifications");
    host.replaceChildren();
    byId("dashboardNotificationDetail").hidden = true;
    host.hidden = false;
    if (!items.length) {
      const empty = document.createElement("p");
      empty.className = "dashboard-signal-history-empty";
      empty.textContent = "No signal notifications yet.";
      host.appendChild(empty);
      return;
    }
    for (const item of items) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "dashboard-notification-row";
      const title = document.createElement("strong");
      title.textContent = item.title || "SIGNAL UPDATE";
      const detail = document.createElement("span");
      detail.textContent = item.body || (item.snapshot?.index || "--") + " • " + (item.snapshot?.symbol || "");
      const time = document.createElement("time");
      time.textContent = notificationTime(item.createdAt);
      row.append(title, detail, time);
      row.addEventListener("click", () => openSignalNotificationDetail(item));
      host.appendChild(row);
    }
  }
  function signalHistoryRowLabel(item) {
    const side = "BUY " + String(item.optionType || item.side || "--");
    const contract = item.symbol || (item.strikePrice ? item.strikePrice + " " + (item.optionType || "") : "CONTRACT");
    const result = signalHistoryExitOutcome(item.reason);
    const pnl = item.grossPnl == null ? (Number.isFinite(Number(item.points)) ? Number(item.points).toFixed(2) + " pts" : "--")
      : (Number(item.grossPnl) >= 0 ? "+₹" : "-₹") + Math.abs(Number(item.grossPnl)).toFixed(2);
    return String(item.index || "--") + " • " + side + " • " + contract + " • " +
      premiumText(item.entryPremium) + " → " + premiumText(item.exitPremium) + " • " + result + " • " + pnl;
  }
  function premiumText(value) {
    return Number.isFinite(Number(value)) && Number(value) > 0
      ? "₹" + Number(value).toFixed(2) : "--";
  }
  function renderSignalHistoryRows() {
    const host = byId("dashboardSignalHistoryRows");
    if (!host || byId("view-history")?.hidden) return;
    const history = (window.MultiIndexPaperTrading?.getHistory?.() || [])
      .filter(item => item && item.exitTime)
      .sort((a, b) => Date.parse(b.exitTime || 0) - Date.parse(a.exitTime || 0));
    host.replaceChildren();
    if (!history.length) {
      const empty = document.createElement("p");
      empty.className = "dashboard-signal-history-empty";
      empty.textContent = "No completed signal history yet.";
      host.appendChild(empty);
      return;
    }
    for (const item of history) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "dashboard-signal-history-row";
      row.textContent = signalHistoryRowLabel(item);
      row.addEventListener("click", () => {
        notificationLayer.hidden = false;
        openSignalNotificationDetail({ snapshot: item });
      });
      host.appendChild(row);
    }
  }
  function syncOpenSignalNotifications() {
    // Read persisted positions even when the live paper monitor is paused or the market is closed.
    const positions = window.MultiIndexPaperTrading?.getPositions?.() || [];
    for (const position of positions) {
      const expiry = formatSignalExpiry(position?.expiry);
      const valid = ["CE", "PE"].includes(position?.optionType) &&
        typeof position?.index === "string" &&
        Number.isFinite(Number(position?.strikePrice)) && Number(position.strikePrice) > 0 &&
        Number.isFinite(Number(position?.entryPremium)) && Number(position.entryPremium) > 0 &&
        Number.isFinite(Number(position?.targetPremium)) && Number(position.targetPremium) > 0 &&
        Number.isFinite(Number(position?.stopLossPremium)) && Number(position.stopLossPremium) > 0 &&
        expiry !== "--";
      if (!valid) continue;
      const positionSignalId = ["position", position.index, position.optionType,
        position.strikePrice, position.expiry, position.entryTime || position.openedAt || position.createdAt || ""].join(":");
      addSignalNotification(positionSignalId, "SIGNAL", {
        title: "BUY " + position.optionType, index: position.index,
        optionType: position.optionType, side: position.optionType,
        strikePrice: position.strikePrice,
        symbol: position.index + " " + position.strikePrice + " " + position.optionType,
        expiry,
        entryPremium: position.entryPremium, targetPremium: position.targetPremium,
        stopLossPremium: position.stopLossPremium,
        entryTime: position.entryTime || position.openedAt || position.createdAt || null,
        exitPremium: null, exitTime: null, outcome: "SIGNAL ACTIVE"
      }, "BUY " + position.optionType + " • " + position.index,
      position.index + " • " + position.strikePrice + " " + position.optionType + " • " + expiry);
    }
  }

  function syncCompletedSignalNotifications() {
    const history = window.MultiIndexPaperTrading?.getHistory?.() || [];
    // History is the source of truth. Recheck every completed record on each refresh;
    // addSignalNotification performs the durable ID-based deduplication. Do not use
    // a separate "seen" list: an old seen key can otherwise permanently suppress
    // a notification that was never actually written to the inbox.
    for (const item of history) {
      if (!item || !item.exitTime) continue;
      const reason = String(item.reason || "").toUpperCase();
      const outcome = signalHistoryExitOutcome(reason);
      if (!["TARGET HIT", "SL HIT", "EARLY EXIT"].includes(outcome)) continue;
      const key = [item.index, item.symbol || item.strikePrice, item.optionType, item.entryTime, item.exitTime].join("|");
      const id = "exit:" + key;
      const pnl = item.grossPnl == null ? Number(item.points) : Number(item.grossPnl);
      const pnlText = Number.isFinite(pnl) ? (item.grossPnl == null ? pnl.toFixed(2) + " pts" : "₹" + pnl.toFixed(2)) : "--";
      const title = outcome === "EARLY EXIT"
        ? earlyExitTitle(item)
        : String(item.index) + " • " + outcome;
      addSignalNotification(id, "EXIT", { ...item, outcome }, title,
        "BUY " + (item.optionType || item.side || "--") + " • " + (item.symbol || item.strikePrice || "CONTRACT") +
        " • Exit " + premiumText(item.exitPremium) + " • " + pnlText);
    }
  }

  function closeOptionChain() {
    if (optionChainModal.hidden) return;
    const panel = byId("optionChainPanel");
    const mount = byId("dashboardOptionStorageMount");
    if (panel && mount) mount.appendChild(panel);
    optionChainModal.hidden = true;
    optionChainModal.setAttribute("aria-hidden", "true");
    document.body.classList.remove("dashboard-option-chain-open");
    const trigger = lastOptionChainTrigger;
    lastOptionChainTrigger = null;
    if (trigger?.isConnected) trigger.focus();
  }

  function openOptionChain(index, trigger) {
    if (!INDEXES.includes(index)) return;
    const selector = byId("indexSelect");
    if (selector && selector.value !== index) {
      selector.value = index;
      selector.dispatchEvent(new Event("change", { bubbles: true }));
    }
    // Keep the first Dashboard page visible; the index chart is not opened here.
    activateView("dashboard");
    showMarketOverview();
    const panel = byId("optionChainPanel");
    const body = byId("dashboardOptionChainModalBody");
    if (!panel || !body) return;
    byId("dashboardOptionChainModalTitle").textContent = index + " OPTION CHAIN";
    const heading = panel.querySelector("h2");
    if (heading) heading.textContent = index + " OPTION CHAIN";
    body.appendChild(panel);
    lastOptionChainTrigger = trigger || null;
    optionChainModal.hidden = false;
    optionChainModal.setAttribute("aria-hidden", "false");
    document.body.classList.add("dashboard-option-chain-open");
    byId("dashboardOptionChainClose")?.focus();
    window.AITradeOptionChainAutoScrollPending = true;
    window.setTimeout(() => window.AITradeRenderOptionChain?.(), 0);
  }

  optionChainModal.addEventListener("click", event => {
    if (event.target?.closest?.("#dashboardOptionChainClose") ||
        event.target?.matches?.("[data-option-chain-dismiss]")) closeOptionChain();
  });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && !optionChainModal.hidden) closeOptionChain();
  });

  function activateView(view) {
    showMarketOverview();
    for (const button of nav.querySelectorAll("[data-view]")) {
      const selected = button.dataset.view === view;
      button.classList.toggle("active", selected);
      button.setAttribute("aria-current", selected ? "page" : "false");
    }
    for (const panel of views.querySelectorAll("[data-view-panel]")) {
      panel.hidden = panel.dataset.viewPanel !== view;
    }
    try { localStorage.setItem("ai-trade-by-darshan-last-view", view); } catch (_) {}
    if (view === "dashboard") window.MultiIndexScanner?.renderLatest?.();
    if (view === "signals") markLiveSignalsRead();
    if (view === "history") renderSignalHistoryRows();
    if (view === "orders" || view === "paper") window.MultiIndexPaperTrading?.render?.();
    refresh();
  }
  nav.addEventListener("click", event => {
    const button = event.target.closest("[data-view]");
    if (button) activateView(button.dataset.view);
  });
  byId("dashboardBackToOverview")?.addEventListener("click", () => {
    showMarketOverview();
    byId("dashboardMarketOverviewContent")?.scrollIntoView({ behavior: "auto", block: "start" });
  });
  // The market-overview shell and its detail containers are now in their final
  // locations. Live data may populate hidden summaries, but heavy tables wait
  // until the user opens the corresponding detail view.
  window.AITradeDashboardLayoutReady = true;
  activateView("dashboard");

  function istDay(value) {
    const stamp = typeof value === "number" ? value : Date.parse(value || "");
    if (!Number.isFinite(stamp)) return null;
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit"
    }).format(new Date(stamp));
  }

  function sessionChange(price, candles, now = Date.now(), livePriceMode = false, previousCloseOverride = null) {
    if (!isPositive(price)) return null;
    let previousClose = isPositive(previousCloseOverride) ? Number(previousCloseOverride) : null;
    if (!isPositive(previousClose)) {
      if (!Array.isArray(candles) || !candles.length) return null;
      const ordered = [...candles].filter(bar => Number.isFinite(Date.parse(bar.timestamp || "")))
        .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
      const days = [...new Set(ordered.map(bar => istDay(bar.timestamp)).filter(Boolean))];
      if (!days.length) return null;
      const latestDay = days[days.length - 1];
      // Prefer the exchange-provided previous close from a fresh LTPC tick.
      // When it is not yet available, preserve the validated candle fallback.
      const previousDay = livePriceMode && latestDay !== istDay(now)
        ? latestDay : days.length >= 2 ? days[days.length - 2] : null;
      if (!previousDay) return null;
      const previousBars = ordered.filter(bar => istDay(bar.timestamp) === previousDay);
      previousClose = Number(previousBars[previousBars.length - 1]?.close);
    }
    if (!isPositive(previousClose)) return null;
    const points = Number(price) - previousClose;
    const percent = points / previousClose * 100;
    return { points, percent, previousClose };
  }

  function getDailyChangeTone(change, dailyChangeReady) {
    const points = Number(change?.points);
    if (dailyChangeReady !== true || !Number.isFinite(points)) return "waiting";
    // Match the two-decimal value shown in the Overview change badge.
    const displayedPoints = Number(points.toFixed(2));
    return displayedPoints > 0 ? "positive" :
      displayedPoints < 0 ? "negative" : "neutral";
  }

  function makeSparkline(candles, tone) {
    const values = (Array.isArray(candles) ? candles : [])
      .slice(-14).map(item => Number(item.close)).filter(Number.isFinite);
    const colorTone = ["positive", "negative", "neutral"].includes(tone) ? tone : "waiting";
    const label = colorTone === "positive" ? "Daily change above previous close" :
      colorTone === "negative" ? "Daily change below previous close" :
      colorTone === "neutral" ? "Daily change is 0.00 versus previous close" :
      "Daily change unavailable; waiting for verified previous close";
    if (values.length < 2) {
      return '<span class="dashboard-spark-empty ' + colorTone +
        '" role="img" aria-label="' + label + '">—</span>';
    }
    const min = Math.min(...values), max = Math.max(...values);
    const range = max - min || 1;
    const points = values.map((value, index) => {
      const x = 2 + index * 96 / (values.length - 1);
      const y = 30 - ((value - min) / range) * 26;
      return x.toFixed(1) + "," + y.toFixed(1);
    }).join(" ");
    const area = "2,33 " + points + " 98,33";
    return '<svg class="dashboard-spark ' + colorTone + '" viewBox="0 0 100 34" role="img" aria-label="' + label + '">' +
      '<polygon points="' + area + '" fill="currentColor" opacity=".10"/>' +
      '<polyline points="' + points + '" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  }

  function getScannerRows() {
    try {
      return Array.isArray(window.MultiIndexScanner?.getResults?.())
        ? window.MultiIndexScanner.getResults() : [];
    } catch (_) { return []; }
  }

  function dashboardLiveSparklineCandles(index, candles, price, receivedAt, useLiveQuote) {
    const baseline = (Array.isArray(candles) ? candles : [])
      .slice(-12)
      .map(bar => Number(bar?.close))
      .filter(value => Number.isFinite(value) && value > 0);
    const baselineSignature = baseline.join("|");
    let history = dashboardLiveSparklineHistory.get(index);
    if (!history || history.baselineSignature !== baselineSignature) {
      history = {
        baselineSignature,
        baseline,
        livePoints: [],
        lastReceivedAt: 0
      };
    }
    const quotePrice = Number(price);
    const quoteStamp = Number(receivedAt);
    if (useLiveQuote && Number.isFinite(quotePrice) && quotePrice > 0 &&
        Number.isFinite(quoteStamp) && quoteStamp > history.lastReceivedAt) {
      history.livePoints.push({ close: quotePrice });
      history.livePoints = history.livePoints.slice(-14);
      history.lastReceivedAt = quoteStamp;
    }
    dashboardLiveSparklineHistory.set(index, history);
    return [
      ...history.baseline.map(close => ({ close })),
      ...history.livePoints
    ].slice(-14);
  }

  function freshIndexQuote(index, now) {
    try {
      const snapshot = window.AITradeGetIndexDisplaySnapshot?.(index, now);
      const price = Number(snapshot?.price);
      return Number.isFinite(price) && price > 0 ? price : null;
    } catch (_) {
      return null;
    }
  }

  function scannerRowIsFresh(row, now) {
    try {
      return window.MultiIndexScanner?.isFreshCandleRow?.(row, now) === true;
    } catch (_) {
      return false;
    }
  }

  function isConfirmedDashboardCandidate(row, allRows, now) {
    const signal = row?.signalStatus;
    const expectedType = signal === "BUY CE" ? "CE" : signal === "BUY PE" ? "PE" : null;
    const side = expectedType === "CE" ? "BULLISH" : expectedType === "PE" ? "BEARISH" : null;
    const contract = row?.optionAnalysis?.contract;
    if (!side || row?.optionAnalysis?.action !== "PRELIMINARY_CANDIDATE" ||
        window.MultiIndexScanner?.isFreshSignalCandidate?.(row, now) !== true ||
        !scannerRowIsFresh(row, now) || contract?.optionType !== expectedType ||
        typeof contract.instrumentKey !== "string" || !contract.instrumentKey ||
        !Number.isFinite(Number(contract.strikePrice)) || Number(contract.strikePrice) <= 0) {
      return false;
    }
    try {
      const alignment = window.MultiIndexScanner?.evaluateMultiTimeframeAlignment?.(
        allRows, row.index, side, Number(row.interval), now
      );
      return alignment?.valid === true;
    } catch (_) {
      return false;
    }
  }

  function hasCompletePrimaryOverview(rows) {
    return INDEXES.every(index => rows.some(row =>
      row?.index === index && Number(row.interval) === 5 && row.overviewBatchReady === true
    ));
  }

  function getIndexData(index, allRows, scannerMode, now) {
    const rows = allRows.filter(row => row?.index === index);
    const fiveMinute = rows.find(row => Number(row.interval) === 5) || null;
    // Each index owns its own candle readiness. One missing/stale index (for
    // example BANKEX) must not suppress the other five Overview mini-charts.
    const hasPrimaryOverviewRow = Boolean(fiveMinute && fiveMinute.overviewBatchReady === true);
    const freshFiveMinuteCandles = scannerMode === "live" && hasPrimaryOverviewRow &&
      scannerRowIsFresh(fiveMinute, now);
    const freshFiveMinute = freshFiveMinuteCandles &&
      ["BULLISH BIAS", "BEARISH BIAS", "SIDEWAYS / MIXED"].includes(String(fiveMinute.status || ""));
    const verifiedCandles = Array.isArray(fiveMinute?.candles) ? fiveMinute.candles : [];
    // Use the same exchange-status-aware display snapshot as the chart header.
    // The scanner can be in historical/idle mode while a validated market quote
    // is still the correct display price; scanner mode must not hide that quote.
    const displaySnapshot = window.AITradeGetIndexDisplaySnapshot?.(index, now) || null;
    const livePrice = Number(displaySnapshot?.price);
    const livePreviousClose = Number(displaySnapshot?.previousClose);
    const hasLiveDisplayPrice = Number.isFinite(livePrice) && livePrice > 0;
    const hasSnapshotPreviousClose = hasLiveDisplayPrice &&
      Number.isFinite(livePreviousClose) && livePreviousClose > 0;
    const officialClose = window.AITradeGetOfficialIndexClose?.(index) || null;
    const officialClosePrice = Number(officialClose?.price);
    const validOfficialClose = Number.isFinite(officialClosePrice) && officialClosePrice > 0;
    const exchangeStatus = window.AITradeGetIndexExchangeMarketStatus?.(index) || null;
    const marketConfirmedClosed = exchangeStatus?.open === false &&
      ["NORMAL_CLOSE", "CLOSING_END"].includes(exchangeStatus?.status);
    const price = hasLiveDisplayPrice
      ? livePrice
      : scannerMode === "live" ? null
      : validOfficialClose ? officialClosePrice : null;
    const priceLabel = String(displaySnapshot?.priceLabel ||
      (validOfficialClose ? "OFFICIAL CLOSE" :
        marketConfirmedClosed ? "CLOSE UNAVAILABLE" :
        scannerMode === "historical" ? "CLOSE UNAVAILABLE" :
        hasPrimaryOverviewRow ? "PRICE" : "LOADING"));
    // Use the snapshot's previous close whenever available, exactly as the chart does.
    // Candle-based fallback remains available only when a verified snapshot
    // does not provide the exchange's previous close.
    // Draw each mini-chart from that index's own fresh 5-minute feed. Do not
    // make all six charts wait for a global six-index completeness flag.
    const candles = hasPrimaryOverviewRow && (freshFiveMinuteCandles || scannerMode === "historical")
      ? verifiedCandles : [];
    const hasChangeReference = hasSnapshotPreviousClose ||
      (scannerMode !== "live" && verifiedCandles.length > 0);
    const change = price != null && hasChangeReference
      ? sessionChange(price, candles, now,
          displaySnapshot?.source === "UPSTOX_LIVE_INDEX_QUOTE",
          hasSnapshotPreviousClose ? livePreviousClose : null)
      : null;
    // Feed the current validated WebSocket quote into the Overview sparkline.
    // The main chart updates on every live tick, while verifiedCandles only
    // changes when a completed 5-minute candle is published; without this
    // provisional point the mini-chart looks frozen between candle closes.
    const sparklineCandles = dashboardLiveSparklineCandles(
      index, candles, price, displaySnapshot?.receivedAt,
      displaySnapshot?.source === "UPSTOX_LIVE_INDEX_QUOTE"
    );
    const historicalBiasReady = hasPrimaryOverviewRow && scannerMode === "historical" &&
      verifiedCandles.length >= 60 &&
      ["BULLISH BIAS", "BEARISH BIAS", "SIDEWAYS / MIXED"].includes(String(fiveMinute?.status || ""));
    const rawTrend = freshFiveMinute || historicalBiasReady ? String(fiveMinute.status || "") : "";
    const trend = rawTrend.includes("BULLISH") ? "BULLISH" :
      rawTrend.includes("BEARISH") ? "BEARISH" :
      rawTrend.includes("SIDEWAYS") ? "SIDEWAYS" : "WAIT";
    const liveCandidate = scannerMode === "live" && price != null && freshFiveMinute
      ? rows.filter(row => ["BUY CE", "BUY PE"].includes(row?.signalStatus) &&
          isConfirmedDashboardCandidate(row, allRows, now))
        .sort((a, b) => Number(a.interval) - Number(b.interval))[0]
      : null;
    const signal = liveCandidate?.signalStatus || "WAIT";
    const state = !hasPrimaryOverviewRow ? "LOADING" :
      scannerMode === "historical" ? "HISTORICAL" :
      scannerMode === "live" && price != null && freshFiveMinute ? "LIVE SCAN" : "WAITING";
    return {
      index, price, priceLabel, change,
      dailyChangeReady: hasSnapshotPreviousClose &&
        Number.isFinite(change?.points) &&
        ["LIVE PRICE", "OFFICIAL CLOSE"].includes(priceLabel),
      trend, candles: sparklineCandles, signal, state, interval: liveCandidate?.interval || 5
    };
  }


  function getDashboardMarketTrend(items) {
    // Average each index's daily percentage move against its own verified
    // exchange previous close. This avoids comparing unlike point scales and
    // does not depend on technical 5-minute trend or a majority vote.
    const validRows = (Array.isArray(items) ? items : []).filter(item =>
      item?.dailyChangeReady === true &&
      Number.isFinite(Number(item.change?.percent))
    );
    const ready = validRows.length;
    const averagePercent = ready
      ? validRows.reduce((total, item) => total + Number(item.change.percent), 0) / ready
      : null;

    // Need at least four fresh, verified daily comparisons. Once ready,
    // positive average = green, negative average = red, exactly zero = yellow.
    if (ready < 4) {
      return { tone: "waiting", label: "WAIT", ready, averagePercent: null };
    }
    if (averagePercent > 0) {
      return { tone: "above-close", label: "MARKET PLUS", ready, averagePercent };
    }
    if (averagePercent < 0) {
      return { tone: "below-close", label: "MARKET MINUS", ready, averagePercent };
    }
    return { tone: "mixed", label: "UNCHANGED", ready, averagePercent };
  }

  function updateDashboardMarketLogo(items) {
    const logo = header.querySelector(".logo");
    if (!logo) return;
    const market = getDashboardMarketTrend(items);
    const colors = {
      "above-close": "#16a34a",
      "below-close": "#dc3545",
      mixed: "#d69e0a",
      waiting: "#8494a8"
    };
    const detail = market.ready < 4
      ? market.ready + "/6 fresh previous-close comparisons"
      : "average daily change " +
        (market.averagePercent > 0 ? "+" : "") + market.averagePercent.toFixed(3) + "%";
    const label = "Market vs previous close: " + market.label + " • " + detail;
    logo.style.color = colors[market.tone] || colors.waiting;
    logo.dataset.marketTrend = market.tone;
    logo.title = label;
    const icon = logo.querySelector("svg");
    if (icon) {
      icon.setAttribute("role", "img");
      icon.setAttribute("aria-label", label);
    }
  }


  function renderDashboardCards() {
    const host = byId("dashboardIndexCards");
    if (!host) return;
    const rows = getScannerRows();
    const scannerMode = window.MultiIndexScanner?.getMode?.() || "idle";
    const now = Date.now();
    const cards = INDEXES.map(index => getIndexData(index, rows, scannerMode, now));
    updateDashboardMarketLogo(cards);

    let closeStatus = byId("dashboardOfficialCloseStatus");
    if (!closeStatus) {
      closeStatus = document.createElement("div");
      closeStatus.id = "dashboardOfficialCloseStatus";
      closeStatus.setAttribute("role", "status");
      closeStatus.setAttribute("aria-live", "polite");
      closeStatus.style.cssText = "margin:8px 0 12px;padding:9px 11px;border:1px solid #294563;border-radius:8px;background:#0b1e33;color:#a9c0da;font-size:11px;line-height:1.45;overflow-wrap:anywhere";
      host.insertAdjacentElement("afterend", closeStatus);
    }
    const closeDiagnostics = window.AITradeGetOfficialIndexCloseDiagnostics?.() || null;
    if (!closeDiagnostics || (!closeDiagnostics.source && closeDiagnostics.loading)) {
      closeStatus.textContent = "OFFICIAL DAILY CLOSE FEED • FETCHING";
      closeStatus.title = "Fetching official daily close data for all six indexes.";
    } else if (closeDiagnostics.error) {
      closeStatus.textContent = "OFFICIAL DAILY CLOSE FEED • API ERROR • " + closeDiagnostics.error;
      closeStatus.title = closeDiagnostics.error;
    } else {
      const nseStatus = closeDiagnostics.marketStatuses?.NSE?.status || "UNKNOWN";
      const bseStatus = closeDiagnostics.marketStatuses?.BSE?.status || "UNKNOWN";
      const missingText = closeDiagnostics.missing?.length
        ? " • MISSING: " + closeDiagnostics.missing.map(row => row.index + " (" + row.reason + ")").join("; ")
        : "";
      closeStatus.textContent = "OFFICIAL DAILY CLOSE FEED • " +
        closeDiagnostics.matchedCloses + "/" + closeDiagnostics.expectedCloses +
        " • NSE " + nseStatus + " • BSE " + bseStatus + missingText;
      closeStatus.title = missingText || "All available official daily closes and exchange market statuses.";
    }

    for (const item of cards) {
      let article = dashboardCardNodes.get(item.index);
      if (!article) {
        article = document.createElement("div");
        article.className = "dashboard-index-card";
        article.dataset.index = item.index;
        article.innerHTML =
          '<button type="button" class="dashboard-index-row" aria-label="Open index chart">' +
            '<span class="dashboard-index-ident"><strong></strong><small class="dashboard-index-price-label"></small><span class="dashboard-index-price-value"></span></span>' +
            '<span class="dashboard-index-change"></span>' +
            '<span class="dashboard-index-spark"></span>' +
            '<span class="dashboard-index-trend"></span>' +
            '<span class="dashboard-index-signal"></span>' +
          '</button>' +
          '<button type="button" class="dashboard-option-chain-btn">OPTION CHAIN</button>';
        article.querySelector(".dashboard-index-row")?.addEventListener("click", () =>
          openIndexDetail(article.dataset.index));
        article.querySelector(".dashboard-option-chain-btn")?.addEventListener("click", event => {
          event.preventDefault();
          event.stopPropagation();
          openOptionChain(article.dataset.index, event.currentTarget);
        });
        dashboardCardNodes.set(item.index, article);
      }

      article.setAttribute("role", "group");
      article.setAttribute("aria-label", item.index + " chart and option chain");
      const chartButton = article.querySelector(".dashboard-index-row");
      if (chartButton) chartButton.setAttribute("aria-label", "Open " + item.index + " chart");
      const hasChange = Number.isFinite(item.change?.points) && Number.isFinite(item.change?.percent);
      const pointsValue = hasChange ? Number(item.change.points) : NaN;
      const percentValue = hasChange ? Number(item.change.percent) : NaN;
      const displayedPointsValue = hasChange ? Number(pointsValue.toFixed(2)) : NaN;
      const displayedPercentValue = hasChange ? Number(percentValue.toFixed(2)) : NaN;
      const pointsText = hasChange
        ? (displayedPointsValue > 0 ? "+" : displayedPointsValue < 0 ? "-" : "") +
          Math.abs(displayedPointsValue).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " pts"
        : "-- pts";
      const pctText = hasChange
        ? (displayedPercentValue > 0 ? "+" : displayedPercentValue < 0 ? "-" : "") +
          Math.abs(displayedPercentValue).toFixed(2) + "%"
        : "--%";
      // The Overview chart symbol and change badge follow this index's own
      // verified daily move versus its exchange previous close, not candle bias.
      const tone = getDailyChangeTone(item.change, item.dailyChangeReady === true && hasChange);
      const signalClass = item.signal === "BUY CE" ? "signal-ce" :
        item.signal === "BUY PE" ? "signal-pe" : "signal-wait";
      const trendText = item.state === "LOADING" ? "LOADING" :
        item.trend === "BULLISH" ? "BULLISH" :
        item.trend === "BEARISH" ? "BEARISH" :
        item.trend === "SIDEWAYS" ? "SIDEWAYS" : "WAIT";

      const indexLabel = article.querySelector(".dashboard-index-ident > strong");
      const priceLabel = article.querySelector(".dashboard-index-price-label");
      const priceValue = article.querySelector(".dashboard-index-price-value");
      const changeNode = article.querySelector(".dashboard-index-change");
      const sparkNode = article.querySelector(".dashboard-index-spark");
      const trendNode = article.querySelector(".dashboard-index-trend");
      const signalNode = article.querySelector(".dashboard-index-signal");

      if (indexLabel && indexLabel.textContent !== item.index) indexLabel.textContent = item.index;
      if (priceLabel && priceLabel.textContent !== item.priceLabel) priceLabel.textContent = item.priceLabel;
      const formattedPrice = money(item.price);
      if (priceValue && priceValue.textContent !== formattedPrice) priceValue.textContent = formattedPrice;
      if (changeNode) {
        let pointsNode = changeNode.querySelector(".dashboard-change-points");
        let percentNode = changeNode.querySelector(".dashboard-change-percent");
        if (!pointsNode || !percentNode) {
          pointsNode = document.createElement("span");
          pointsNode.className = "dashboard-change-points";
          percentNode = document.createElement("span");
          percentNode.className = "dashboard-change-percent";
          changeNode.replaceChildren(pointsNode, percentNode);
        }
        if (changeNode.className !== "dashboard-index-change " + tone) {
          changeNode.className = "dashboard-index-change " + tone;
        }
        pointsNode.textContent = pointsText;
        percentNode.textContent = pctText;
        changeNode.setAttribute("aria-label", pointsText + ", " + pctText);
      }

      const sparkSignature = tone + "|" + (Array.isArray(item.candles)
        ? item.candles.slice(-14).map(candle => String(candle?.close ?? "")).join(",")
        : "");
      if (sparkNode && article.dataset.sparkSignature !== sparkSignature) {
        sparkNode.innerHTML = makeSparkline(item.candles, tone);
        article.dataset.sparkSignature = sparkSignature;
      }
      if (trendNode && trendNode.textContent !== trendText) trendNode.textContent = trendText;
      if (signalNode) {
        if (signalNode.className !== "dashboard-index-signal " + signalClass) {
          signalNode.className = "dashboard-index-signal " + signalClass;
        }
        const signalText = item.state === "LOADING" ? "LOADING" : item.signal;
        if (signalNode.textContent !== signalText) signalNode.textContent = signalText;
      }

      // Append only on first creation or if another component detached the card.
      // Never replace the six live buttons during the periodic quote refresh.
      if (article.parentElement !== host) host.appendChild(article);
    }

    const tag = byId("dashboardPreviewTag");
    const previewText = "READ-ONLY • NO BROKER ORDERS";
    if (tag && tag.textContent !== previewText) tag.textContent = previewText;
  }

  // The market-data layer calls this directly after REST/WebSocket quote batches,
  // even when the Overview panel is temporarily hidden behind the index chart.
  window.AITradeRefreshDashboardOverview = renderDashboardCards;

  function renderPreviousDayLevels() {
    const host = byId("dashboardPreviousDayLevels");
    if (!host) return;
    const rows = getScannerRows();
    if (!hasCompletePrimaryOverview(rows)) return;
    const signature = INDEXES.map(index => {
      const row = rows.find(item => item?.index === index && Number(item.interval) === 5);
      const candles = Array.isArray(row?.candles) ? row.candles : [];
      return index + ":" + candles.map(bar =>
        [bar?.timestamp || "", bar?.high ?? "", bar?.low ?? ""].join(",")
      ).join(";");
    }).join("|");
    if (signature === previousDayLevelsSignature) return;
    previousDayLevelsSignature = signature;
    host.replaceChildren();

    for (const index of INDEXES) {
      const row = rows.find(item => item?.index === index && Number(item.interval) === 5);
      const levels = window.DashboardMarketLevels?.calculatePreviousSessionLevels?.(
        Array.isArray(row?.candles) ? row.candles : [], Date.now(), 5, 60
      ) || null;
      const card = document.createElement("article");
      card.className = "dashboard-level-card";

      const heading = document.createElement("div");
      heading.className = "dashboard-level-card-heading";
      const name = document.createElement("strong");
      name.textContent = index;
      const date = document.createElement("small");
      if (levels?.date) {
        const parsed = new Date(levels.date + "T12:00:00+05:30");
        date.textContent = new Intl.DateTimeFormat("en-IN", {
          day: "2-digit", month: "short", year: "numeric", timeZone: "Asia/Kolkata"
        }).format(parsed);
      } else {
        date.textContent = "DATA NOT READY";
      }
      heading.append(name, date);

      const values = document.createElement("div");
      values.className = "dashboard-level-values";
      const high = document.createElement("div");
      high.className = "dashboard-level-value pdh";
      high.innerHTML = '<small>PDH</small><strong></strong>';
      high.querySelector("strong").textContent = levels ? money(levels.high) : "--";
      const low = document.createElement("div");
      low.className = "dashboard-level-value pdl";
      low.innerHTML = '<small>PDL</small><strong></strong>';
      low.querySelector("strong").textContent = levels ? money(levels.low) : "--";
      values.append(high, low);
      card.append(heading, values);
      host.appendChild(card);
    }
  }

  function renderAccuracy() {
    const summary = window.MultiIndexPaperTrading?.getAccuracySummary?.() || null;
    const formatPercent = value => Number.isFinite(value) ? value.toFixed(1) + "%" : "--";
    byId("dashboardProfitPct").textContent = formatPercent(summary?.profitPercent);
    byId("dashboardLossPct").textContent = formatPercent(summary?.lossPercent);
    byId("dashboardAccuracyPct").textContent = formatPercent(summary?.overallAccuracyPercent);
  }


  function tradeTypeForInterval(interval) {
    const minutes = Number(interval);
    if (!Number.isFinite(minutes) || minutes <= 0) return null;
    // Trade type follows the signal timeframe: <=15m intraday, 30-60m short-term,
    // and 120m+ longer-horizon context. It is a label, not a guaranteed holding period.
    if (minutes <= 15) return "INTRADAY";
    if (minutes <= 60) return "SHORT TERM";
    return "LONG TERM";
  }

  function formatSignalExpiry(value) {
    const stamp = Date.parse(String(value || "") + (String(value || "").length === 10 ? "T00:00:00Z" : ""));
    if (!Number.isFinite(stamp)) return "--";
    return new Intl.DateTimeFormat("en-GB", {
      day: "2-digit", month: "short", year: "numeric", timeZone: "UTC"
    }).format(new Date(stamp)).toUpperCase();
  }

  function formatPremium(value) {
    const amount = Number(value);
    return Number.isFinite(amount) && amount > 0
      ? "₹" + amount.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      : "--";
  }

  function formatIndexLevel(value) {
    const amount = Number(value);
    return Number.isFinite(amount) && amount > 0
      ? "₹" + amount.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      : "--";
  }

  function earlyExitTitle(item) {
    const grossPnl = item?.grossPnl == null ? NaN : Number(item.grossPnl);
    const premiumPoints = item?.points == null ? NaN : Number(item.points);
    const outcome = Number.isFinite(grossPnl) ? grossPnl :
      Number.isFinite(premiumPoints) ? premiumPoints : null;
    if (outcome == null) return "EARLY EXIT";
    if (outcome > 0) return "EARLY EXIT • PROFIT";
    if (outcome < 0) return "EARLY EXIT • LOSS";
    return "EARLY EXIT • BREAKEVEN";
  }

  function exitReasonLabel(item) {
    const reason = String(item?.reason || "").toUpperCase();
    if (reason === "EARLY_EXIT") return "2× 5m REVERSAL";
    if (reason === "UNDERLYING_STOP_LOSS") return "UNDERLYING STOP LOSS";
    if (reason === "UNDERLYING_TARGET") return "UNDERLYING TARGET";
    if (reason === "UNDERLYING_MARKET_CLOSE" || reason === "MARKET_CLOSE") return "MARKET CLOSE";
    if (reason === "SESSION_RECOVERY_EXIT") return "SESSION RECOVERY";
    if (reason === "TARGET") return "OPTION PREMIUM TARGET";
    if (reason === "STOP_LOSS") return "OPTION PREMIUM STOP LOSS";
    return reason ? reason.replaceAll("_", " ") : "NOT RECORDED";
  }

  function makeLiveSignalCard(data) {
    const card = document.createElement("article");
    card.className = "dashboard-live-signal-card " +
      (data.kind === "exit" ? "is-exit" : data.optionType === "PE" ? "is-pe" : "is-ce");

    const heading = document.createElement("div");
    heading.className = "dashboard-live-signal-heading";
    const title = document.createElement("strong");
    title.className = "dashboard-live-signal-title";
    title.textContent = data.title;
    const type = document.createElement("span");
    type.className = "dashboard-live-signal-type";
    type.textContent = data.tradeType || "INTRADAY";
    heading.append(title, type);

    const contract = document.createElement("div");
    contract.className = "dashboard-live-signal-contract";
    contract.textContent = data.index + " • " + data.strikePrice + " " + (data.optionType || "");

    const fields = document.createElement("div");
    fields.className = "dashboard-live-signal-fields";
    const entries = Array.isArray(data.fields) ? data.fields : data.kind === "exit"
      ? [["EXPIRY", data.expiry], ["ENTRY", formatPremium(data.entry)],
         ["EXIT", formatPremium(data.exit)], ["TARGET", formatPremium(data.target)],
         ["STOP LOSS", formatPremium(data.stopLoss)], ...(data.exitReason != null ? [["EXIT TRIGGER", data.exitReason]] : []), ...(data.pnl != null ? [["P&L", data.pnl]] : [])]
      : [["EXPIRY", data.expiry], ["ENTRY", formatPremium(data.entry)],
         ["TARGET", formatPremium(data.target)], ["STOP LOSS", formatPremium(data.stopLoss)]];
    for (const [label, value] of entries) {
      const field = document.createElement("div");
      field.className = "dashboard-live-signal-field";
      const caption = document.createElement("small");
      caption.textContent = label;
      const amount = document.createElement("strong");
      amount.textContent = value || "--";
      field.append(caption, amount);
      fields.appendChild(field);
    }
    card.append(heading, contract, fields);
    return card;
  }

  function commitLiveSignalCards(host, status, cards, statusText) {
    const signature = statusText + "|" + cards.map(card =>
      card.className + ":" + card.textContent
    ).join("|");
    if (signature !== liveSignalCardsSignature) {
      liveSignalCardsSignature = signature;
      host.replaceChildren(...cards);
    }
    if (status.textContent !== statusText) status.textContent = statusText;
  }

  function renderLiveSignalCards() {
    const host = byId("dashboardSignalCards");
    const status = byId("dashboardSignalStatus");
    if (!host || !status) return;

    const now = Date.now();
    const modeText = (byId("headerMode")?.textContent || "").toUpperCase();
    const scannerMode = window.MultiIndexScanner?.getMode?.() || "idle";
    const sourceStatus = (byId("dataSourceStatus")?.textContent || "").toUpperCase();
    const scenarioStatus = (byId("scenarioStatus")?.textContent || "").toUpperCase();
    const marketText = sourceStatus + " " + scenarioStatus;

    if (/MARKET CLOSED|CLOSING_END/.test(marketText)) {
      commitLiveSignalCards(host, status, [], "MARKET CLOSED • LIVE SIGNALS PAUSED");
      return;
    }
    if (!modeText.includes("LIVE")) {
      commitLiveSignalCards(host, status, [], "LIVE MODE REQUIRED");
      return;
    }
    if (scannerMode !== "live") {
      const pausedStatus = /HISTORICAL/.test(marketText)
        ? "LIVE DATA NOT AVAILABLE • SIGNALS PAUSED"
        : "LIVE DATA NOT VERIFIED • SIGNALS PAUSED";
      commitLiveSignalCards(host, status, [], pausedStatus);
      return;
    }

    const scannerRows = getScannerRows();
    const paperManagerEnabled = window.MultiIndexPaperTrading?.isEnabled?.() === true;
    const positions = paperManagerEnabled
      ? (window.MultiIndexPaperTrading?.getPositions?.() || []) : [];
    const activePositionIndexes = new Set(positions.map(position => position.index));
    const validPositions = positions.filter(position => {
      const expiry = String(position?.expiry || "");
      const interval = Number(position?.interval);
      const quoteRaw = position?.lastQuoteAt;
      const quoteAt = typeof quoteRaw === "number" ? quoteRaw : Date.parse(String(quoteRaw || ""));
      const quoteAge = now - quoteAt;
      const quoteFresh = Number.isFinite(quoteAt) && quoteAge >= -30000 && quoteAge <= 15000;
      const quoteVerified = /FRESH LIVE BID|LIVE BID.*ASK VERIFIED/i.test(String(position?.quoteStatus || ""));
      const statusHealthy = !/PAUSED|STALE|FAILED|CLOSED|WAITING/i.test(String(position?.status || ""));
      const validContract = ["CE", "PE"].includes(position?.optionType) &&
        typeof position?.index === "string" &&
        Number.isFinite(Number(position?.strikePrice)) && Number(position.strikePrice) > 0 &&
        Number.isFinite(Number(position?.entryPremium)) && Number(position.entryPremium) > 0 &&
        Number.isFinite(Number(position?.targetPremium)) && Number(position.targetPremium) > 0 &&
        Number.isFinite(Number(position?.stopLossPremium)) && Number(position.stopLossPremium) > 0 &&
        Number.isFinite(interval) && interval > 0 && formatSignalExpiry(expiry) !== "--";
      const earlyExitPending = position?.pendingExitReason === "EARLY_EXIT" ||
        /UNDERLYING EXIT/i.test(String(position?.status || ""));
      return validContract && (earlyExitPending || (quoteFresh && quoteVerified && statusHealthy));
    });

    const cards = [];
    const candidateRows = scannerRows
      .filter(row => ["BUY CE", "BUY PE"].includes(row?.signalStatus) &&
        !activePositionIndexes.has(row?.index) &&
        isConfirmedDashboardCandidate(row, scannerRows, now) &&
        freshIndexQuote(row.index, now) != null)
      .sort((a, b) => INDEXES.indexOf(a.index) - INDEXES.indexOf(b.index) ||
        Number(a.interval) - Number(b.interval));
    const selectedCandidates = [];
    const selectedIndexSet = new Set();
    for (const row of candidateRows) {
      if (selectedIndexSet.has(row.index)) continue;
      selectedIndexSet.add(row.index);
      selectedCandidates.push(row);
    }
    for (const row of selectedCandidates) {
      const contract = row.optionAnalysis.contract;
      const plan = row.optionAnalysis.underlyingPlan || {};
      const expiry = formatSignalExpiry(contract.expiry);
      if (expiry === "--" || !Number.isFinite(Number(contract.ltp)) || Number(contract.ltp) <= 0 ||
          ![plan.entry, plan.stopLoss, plan.target].every(value =>
            Number.isFinite(Number(value)) && Number(value) > 0)) continue;
      const signalId = ["signal", row.index, row.interval, String(row.lastCandleAt || new Date().toISOString()).slice(0, 10), row.signalStatus,
        contract.strikePrice, contract.optionType, contract.expiry].join(":");
      addSignalNotification(signalId, "SIGNAL", {
        title: row.signalStatus, index: row.index, optionType: contract.optionType,
        side: contract.optionType, strikePrice: contract.strikePrice, symbol: row.index + " " + contract.strikePrice + " " + contract.optionType,
        expiry, entryPremium: contract.ltp, targetPremium: plan.target, stopLossPremium: plan.stopLoss,
        entryLabel: "SPOT TARGET", stopLossLabel: "SPOT STOP LOSS", levelType: "SPOT",
        entryTime: row.lastCandleAt, exitPremium: null, exitTime: null,
        outcome: "SIGNAL ACTIVE"
      }, row.signalStatus + " • " + row.index,
      row.index + " • " + contract.strikePrice + " " + contract.optionType + " • " + expiry);
      cards.push(makeLiveSignalCard({
        kind: "signal",
        title: row.signalStatus,
        index: row.index,
        strikePrice: contract.strikePrice,
        optionType: contract.optionType,
        expiry,
        tradeType: tradeTypeForInterval(row.interval),
        fields: [
          ["TIMEFRAME", Number(row.interval) + " MIN"],
          ["EXPIRY", expiry],
          ["CHAIN LTP", formatPremium(contract.ltp)],
          ["SPOT ENTRY", formatIndexLevel(plan.entry)],
          ["SPOT TARGET", formatIndexLevel(plan.target)],
          ["SPOT SL", formatIndexLevel(plan.stopLoss)]
        ]
      }));
    }
    const signalCardCount = cards.length;
    for (const position of validPositions) {
      const tradeType = tradeTypeForInterval(position.interval);
      const earlyExitPending = position.pendingExitReason === "EARLY_EXIT" ||
        /UNDERLYING EXIT/i.test(String(position.status || ""));
      // Open paper positions are also shown as validated Live Signals. Ensure
      // they have an inbox entry even when their original scanner candidate
      // was created before this page/session loaded.
      const positionSignalId = ["position", position.index, position.optionType,
        position.strikePrice, position.expiry, position.entryTime || position.openedAt || position.createdAt || ""].join(":");
      addSignalNotification(positionSignalId, "SIGNAL", {
        title: "BUY " + position.optionType, index: position.index,
        optionType: position.optionType, side: position.optionType,
        strikePrice: position.strikePrice,
        symbol: position.index + " " + position.strikePrice + " " + position.optionType,
        expiry: formatSignalExpiry(position.expiry),
        entryPremium: position.entryPremium, targetPremium: position.targetPremium,
        stopLossPremium: position.stopLossPremium,
        entryTime: position.entryTime || position.openedAt || position.createdAt || null,
        exitPremium: null, exitTime: null, outcome: "SIGNAL ACTIVE"
      }, "BUY " + position.optionType + " • " + position.index,
      position.index + " • " + position.strikePrice + " " + position.optionType +
        " • " + formatSignalExpiry(position.expiry));
      cards.push(makeLiveSignalCard({
        kind: earlyExitPending ? "exit" : "signal",
        title: earlyExitPending ? "EARLY EXIT" : "BUY " + position.optionType,
        index: position.index,
        strikePrice: position.strikePrice,
        optionType: position.optionType,
        expiry: formatSignalExpiry(position.expiry),
        entry: position.entryPremium,
        target: position.targetPremium,
        stopLoss: position.stopLossPremium,
        exit: earlyExitPending && Number.isFinite(Number(position.lastBid)) ? position.lastBid : null,
        tradeType
      }));
    }

    const recentExits = (paperManagerEnabled
      ? (window.MultiIndexPaperTrading?.getHistory?.() || []) : [])
      .map(item => {
        const reason = String(item?.reason || "").toUpperCase();
        // Underlying index stop/target exits close the option before its own
        // premium target/stop. Label those as EARLY EXIT; only exact option
        // premium reasons may be shown as TARGET or SL HIT.
        const isEarlyExit = reason.includes("EARLY_EXIT") || reason.startsWith("UNDERLYING_");
        const title = isEarlyExit ? earlyExitTitle(item) :
          reason === "TARGET" ? "TARGET" :
          reason === "STOP_LOSS" ? "SL HIT" : null;
        const grossPnl = item?.grossPnl == null ? NaN : Number(item.grossPnl);
        const pnl = Number.isFinite(grossPnl) ? formatSignedRupees(grossPnl) : null;
        const exitReason = exitReasonLabel(item);
        const exitedAt = Date.parse(String(item?.exitTime || ""));
        return title && Number.isFinite(exitedAt) && now - exitedAt >= 0 && now - exitedAt <= 5 * 60 * 1000
          ? { item, title, exitedAt, pnl, exitReason } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.exitedAt - a.exitedAt)
      .slice(0, 4);

    for (const event of recentExits) {
      const item = event.item;
      if (!Number.isFinite(Number(item?.strikePrice)) ||
          !Number.isFinite(Number(item?.entryPremium)) ||
          !Number.isFinite(Number(item?.exitPremium))) continue;
      cards.push(makeLiveSignalCard({
        kind: "exit",
        title: event.title,
        index: item.index,
        strikePrice: item.strikePrice,
        optionType: item.optionType,
        expiry: formatSignalExpiry(item.expiry),
        entry: item.entryPremium,
        exit: item.exitPremium,
        target: item.targetPremium,
        stopLoss: item.stopLossPremium,
        tradeType: tradeTypeForInterval(item.interval),
        pnl: event.pnl,
        exitReason: event.exitReason
      }));
    }

    commitLiveSignalCards(host, status, cards, signalCardCount
      ? signalCardCount + " LIVE SIGNAL(S) • SPOT LEVELS • CHAIN LTP SNAPSHOT"
      : cards.length ? "" : "WAIT • NO CONFIRMED SETUP");
  }

  function formatSignedRupees(value) {
    if (value == null) return "--";
    const number = Number(value);
    if (!Number.isFinite(number)) return "--";
    return (number > 0 ? "+₹" : number < 0 ? "-₹" : "₹") +
      Math.abs(number).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function renderWallet() {
    if (byId("view-paper")?.hidden) return;
    const wallet = window.MultiIndexPaperTrading?.getWalletSnapshot?.();
    if (!wallet) return;
    const realized = Number(wallet.realizedPnl);
    const unrealized = wallet.unrealizedPnl == null ? null : Number(wallet.unrealizedPnl);
    const totalPnl = Number.isFinite(realized) && Number.isFinite(unrealized)
      ? realized + unrealized : null;
    const fields = {
      paperWalletCurrent: moneyRupees(wallet.currentBalance),
      paperWalletInitial: moneyRupees(wallet.initialBalance),
      paperWalletAvailable: moneyRupees(wallet.availableBalance),
      paperWalletInvested: moneyRupees(wallet.investedAmount),
      paperWalletRealized: formatSignedRupees(wallet.realizedPnl),
      paperWalletUnrealized: formatSignedRupees(wallet.unrealizedPnl),
      paperWalletTotalPnl: formatSignedRupees(totalPnl)
    };
    for (const [id, value] of Object.entries(fields)) {
      const node = byId(id);
      if (node) node.textContent = value;
    }
    const pnlFields = [
      ["paperWalletRealized", realized],
      ["paperWalletUnrealized", unrealized],
      ["paperWalletTotalPnl", totalPnl]
    ];
    for (const [id, amount] of pnlFields) {
      const node = byId(id);
      const card = node?.closest(".paper-wallet-grid > div");
      if (!card) continue;
      card.classList.remove("wallet-pnl-profit", "wallet-pnl-loss", "wallet-pnl-neutral");
      card.classList.add(!Number.isFinite(amount) || amount === 0
        ? "wallet-pnl-neutral" : amount > 0 ? "wallet-pnl-profit" : "wallet-pnl-loss");
    }
  }

  let indexPerformanceSignature = "";

  function renderIndexPerformance() {
    const body = byId("dashboardIndexPerformanceRows");
    const getSummary = window.MultiIndexPaperTrading?.getIndexPerformanceSummary;
    if (!body || typeof getSummary !== "function") return;

    const summaries = INDEXES.map(index => getSummary(index));
    const signature = JSON.stringify(summaries);
    if (signature === indexPerformanceSignature && body.children.length === INDEXES.length) return;

    const formatPercent = value => Number.isFinite(value) ? value.toFixed(1) + "%" : "--";
    const formatPoints = value => Number.isFinite(value)
      ? (value > 0 ? "+" : "") + value.toFixed(2) : "--";
    const fragment = document.createDocumentFragment();

    for (const summary of summaries) {
      if (!summary) continue;
      const row = document.createElement("tr");
      row.dataset.index = summary.index;
      const hasTrades = summary.totalClosedTrades > 0;
      const values = [
        summary.index,
        String(summary.totalClosedTrades),
        hasTrades ? formatPercent(summary.profitPercent) : "--",
        hasTrades ? formatPercent(summary.lossPercent) : "--",
        hasTrades ? formatPercent(summary.overallAccuracyPercent) : "--",
        hasTrades ? formatPoints(summary.netPoints) : "--",
        summary.wins + " W • " + summary.losses + " L"
      ];

      values.forEach((value, index) => {
        const cell = document.createElement("td");
        cell.textContent = value;
        if (index === 5 && hasTrades && Number.isFinite(summary.netPoints)) {
          cell.dataset.direction = summary.netPoints > 0 ? "positive"
            : summary.netPoints < 0 ? "negative" : "flat";
        }
        row.appendChild(cell);
      });
      fragment.appendChild(row);
    }

    body.replaceChildren(fragment);
    indexPerformanceSignature = signature;
  }

  function renderOrdersState() {
    if (byId("view-orders")?.hidden) return;
    const positions = window.MultiIndexPaperTrading?.getPositions?.() || [];
    const multiHistory = window.MultiIndexPaperTrading?.getHistory?.() || [];
    const legacyRows = byId("paperJournalRows");
    const hasLegacyHistory = Boolean(legacyRows && Array.from(legacyRows.children).some(row => row.querySelectorAll("td").length >= 6));
    const hasActiveOrders = positions.length > 0;
    const hasMultiHistory = multiHistory.length > 0;

    const empty = byId("dashboardOrdersEmpty");
    if (empty) empty.hidden = hasActiveOrders;

    const multiPanel = byId("multiIndexPaperPanel");
    if (multiPanel) multiPanel.hidden = !hasActiveOrders && !hasMultiHistory;

    const activeBlock = multiPanel?.querySelector(".dashboard-active-orders-block");
    if (activeBlock) activeBlock.hidden = !hasActiveOrders;

    const completedBlock = multiPanel?.querySelector(".dashboard-completed-orders-block");
    if (completedBlock) completedBlock.hidden = !hasMultiHistory;

    const legacyPanel = byId("paperJournalPanel");
    if (legacyPanel) legacyPanel.hidden = !hasLegacyHistory;

    // With no open position, show NO ACTIVE ORDERS. If there are no past trades,
    // this is the only content inside the Orders view; completed records stay below when present.
  }

  function refresh() {
    if (!byId("view-dashboard")?.hidden) {
      renderDashboardCards();
      renderPreviousDayLevels();
      renderAccuracy();
    }
    // Notifications must synchronize independently of Live Signals rendering:
    // market-closed / stale-feed guards must not block local inbox backfill.
    syncOpenSignalNotifications();
    syncCompletedSignalNotifications();
    renderLiveSignalCards();
    if (!byId("view-history")?.hidden) renderSignalHistoryRows();
    if (!byId("view-paper")?.hidden) {
      renderWallet();
      renderIndexPerformance();
    }
    if (!byId("view-orders")?.hidden) renderOrdersState();
    // Settings are synchronized on open or on a user selection, not every poll.
  }

  window.addEventListener("ai-trade-index-quotes-updated", () => {
    // Keep the Overview cards current even while the chart detail is open.
    renderDashboardCards();
  });

  updateSignalUnreadBadge();
  refresh();
  const requestedNotificationId = new URLSearchParams(window.location.search).get("notificationId");
  if (requestedNotificationId) {
    const targetId = requestedNotificationId.replace(/^signal-/, "");
    const pendingNotification = readSignalNotifications().find(item => item.id === targetId);
    if (pendingNotification) {
      openSignalNotificationCenter();
      openSignalNotificationDetail(pendingNotification);
      try { window.history.replaceState({}, "", window.location.pathname + window.location.hash); } catch (_) {}
    }
  }
  // Retain the low-frequency refresh for signals, wallet and status housekeeping.
  // Live Overview quotes are event-driven and do not wait for this interval.
  window.setInterval(refresh, 3000);
  window.addEventListener("storage", event => {
    if (event.key === THEME_KEY) applyTheme(event.newValue === "dark" ? "dark" : "light");
  });
})();
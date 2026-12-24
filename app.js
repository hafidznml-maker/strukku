(function (global) {
  /**
   * Konfigurasi Master Template Google Sheets (opsional untuk pembuat aplikasi).
   * Isi dengan link template Google Sheets berakhiran /copy, contoh:
   * 'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/copy'
   * Biarkan kosong ('') jika pengguna menggunakan mode pasang manual.
   */
  const SHEET_TEMPLATE_COPY_URL = 'https://docs.google.com/spreadsheets/d/1mTiEd_GmE3c8B5Cc2vM6FrbxhNlHVyg7-uYYloLYyH4/copy';

  const { Categories, DB, Gemini, Charts } = global.StrukKu;
  const {
    EXPENSE_CATEGORIES,
    INCOME_CATEGORIES,
    iconSvg,
    getCategory,
    formatIDR,
    parseIDR,
    todayISO,
    currentMonthKey,
    formatDateID,
    formatMonthLabel
  } = Categories;

  let state = null;
  let activeTab = 'home';
  let activeAnalyticsSubTab = 'report';
  let historyViewMode = 'list';
  let selectedMonth = currentMonthKey();
  let selectedCalendarDate = todayISO();
  let historyFilter = { q: '', type: 'all', walletId: 'all' };
  let widgetMode = { active: false, type: 'expense', savedTx: null };
  let deferredInstallPrompt = null;
  let proxyStatus = { checked: false, available: false, requireAccessCode: false, dailyLimit: null, url: '' };
  let installBannerDismissed = (() => {
    try {
      return localStorage.getItem('strukku_install_dismissed') === '1';
    } catch {
      return false;
    }
  })();

  // UI-only tutorial progress & "Baru" badge flags (stored separately from transaction data)
  const TUTORIAL_LS_KEY = 'strukku_tutorial_state_v1';
  function getTutorialState() {
    const def = {
      seenLiveTable: false,
      seenSheets: false,
      sheetsMode: SHEET_TEMPLATE_COPY_URL ? 'template' : 'manual',
      sheetsStep: 1,
      completedSteps: {}
    };
    try {
      const raw = localStorage.getItem(TUTORIAL_LS_KEY);
      if (!raw) return def;
      const parsed = JSON.parse(raw);
      return { ...def, ...parsed, completedSteps: { ...(parsed.completedSteps || {}) } };
    } catch {
      return def;
    }
  }
  function saveTutorialState(patch) {
    const next = { ...getTutorialState(), ...patch };
    try {
      localStorage.setItem(TUTORIAL_LS_KEY, JSON.stringify(next));
    } catch {}
    return next;
  }

  function isStandaloneMode() {
    return (
      window.matchMedia('(display-mode: standalone)').matches ||
      window.navigator.standalone === true
    );
  }

  function isIOSDevice() {
    return /iphone|ipad|ipod/i.test(navigator.userAgent || '');
  }

  function willUseProxy() {
    const mode = state?.settings?.aiMode || 'auto';
    const hasPersonalKey = Boolean(state?.settings?.geminiApiKey?.trim());
    if (mode === 'proxy') return true;
    if (mode === 'direct') return false;
    return !hasPersonalKey && proxyStatus.available;
  }

  function isAiReady() {
    const mode = state?.settings?.aiMode || 'auto';
    const hasPersonalKey = Boolean(state?.settings?.geminiApiKey?.trim());
    if (mode === 'proxy') return proxyStatus.available || Boolean(state?.settings?.proxyUrl?.trim());
    if (mode === 'direct') return hasPersonalKey;
    return hasPersonalKey || proxyStatus.available;
  }

  // Temp state for receipt scan session
  let scanSession = null;

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
  }

  function applyTheme() {
    const dark = Boolean(state?.settings?.darkMode);
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', dark ? '#0f172a' : '#059669');
  }

  function shiftMonth(monthKey, delta) {
    const [y, m] = monthKey.split('-').map(Number);
    const d = new Date(y, m - 1 + delta, 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }

  function getMonthTransactions(monthKey) {
    return state.transactions
      .filter((t) => (t.date || '').startsWith(monthKey))
      .sort((a, b) => (b.date + (b.time || '')).localeCompare(a.date + (a.time || '')));
  }

  function formatMoney(amount, compact = false) {
    if (state.settings.hideBalances) return 'Rp ••••••';
    return formatIDR(amount, compact);
  }

  function updateHeader() {
    const [y, m] = selectedMonth.split('-').map(Number);
    const shortMonths = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
    $('#currentMonthLabel').textContent = `${shortMonths[(m || 1) - 1]} ${y}`;
    $$('.nav-item').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === activeTab);
    });
  }

  async function persistAndRender(syncOp = null) {
    await DB.saveState(state);
    render();
    if (syncOp && state?.settings?.sheetsAutoSync && state?.settings?.sheetsWebhookUrl) {
      enqueueAndSyncSheets(syncOp);
    }
  }

  const APPS_SCRIPT_CODE = `/**
 * StrukKu — Google Apps Script Web App (Sinkronisasi Google Sheets Pribadi)
 *
 * Skrip ini berjalan 100% di akun Google Drive pribadi masing-masing pengguna.
 * Tidak ada Spreadsheet ID yang di-hardcode: otomatis memakai Spreadsheet aktif.
 */

var SHEET_NAME = 'Transaksi StrukKu';
var WALLET_SHEET_NAME = 'Dompet';
var HEADERS = [
  'ID Transaksi',
  'Tanggal',
  'Jam',
  'Tipe',
  'Toko / Keterangan',
  'Kategori',
  'Dompet',
  'Nominal',
  'Sumber',
  'Catatan'
];
var WALLET_HEADERS = ['ID Dompet', 'Nama Dompet', 'Jenis', 'Saldo Awal (Rp)'];

function getOrCreateSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) {
    sheet = ss.getSheets()[0];
    if (sheet.getLastRow() === 0) {
      sheet.setName(SHEET_NAME);
    } else {
      sheet = ss.insertSheet(SHEET_NAME);
    }
  }
  ensureStructure_(sheet);
  return { ss: ss, sheet: sheet };
}

function syncWalletsSheet_(ss, wallets) {
  if (!Array.isArray(wallets)) return;
  var wSheet = ss.getSheetByName(WALLET_SHEET_NAME);
  if (!wSheet) {
    wSheet = ss.insertSheet(WALLET_SHEET_NAME);
  }
  wSheet.clearContents();
  wSheet.getRange('A1:B1').setValues([['Total Saldo Awal', '=SUM(D4:D)']]);
  wSheet.getRange('A1:B1').setFontWeight('bold').setBackground('#ecfdf5');
  wSheet.getRange('B1').setNumberFormat('#,##0');

  wSheet.getRange(3, 1, 1, WALLET_HEADERS.length).setValues([WALLET_HEADERS]);
  wSheet.getRange(3, 1, 1, WALLET_HEADERS.length).setFontWeight('bold').setBackground('#059669').setFontColor('#ffffff');
  wSheet.setFrozenRows(3);

  if (wallets.length > 0) {
    var rows = [];
    for (var i = 0; i < wallets.length; i++) {
      var w = wallets[i] || {};
      rows.push([
        String(w.id || ''),
        String(w.name || ''),
        String(w.type || ''),
        Number(w.initialBalance) || 0
      ]);
    }
    wSheet.getRange(4, 1, rows.length, WALLET_HEADERS.length).setValues(rows);
    wSheet.getRange(4, 4, rows.length, 1).setNumberFormat('#,##0');
  }
}

function ensureStructure_(sheet) {
  var hRange = sheet.getRange(3, 1, 1, HEADERS.length);
  var curHeaders = hRange.getValues()[0];
  var needsSetup = curHeaders[0] !== HEADERS[0] || curHeaders[7] !== HEADERS[7];

  if (needsSetup) {
    // Baris 1: Ringkasan otomatis berbasis rumus spreadsheet (Saldo Awal tidak dihitung sebagai Pemasukan)
    sheet.getRange('A1:H1').setValues([[
      'Total Pemasukan',
      '=SUMIF(D4:D,"Pemasukan",H4:H)',
      'Total Pengeluaran',
      '=SUMIF(D4:D,"Pengeluaran",H4:H)',
      'Selisih',
      '=B1-D1',
      'Jumlah Data',
      '=COUNTA(A4:A)'
    ]]);
    sheet.getRange('A1:H1').setFontWeight('bold').setBackground('#ecfdf5');
    sheet.getRange('B1').setNumberFormat('#,##0');
    sheet.getRange('D1').setNumberFormat('#,##0');
    sheet.getRange('F1').setNumberFormat('#,##0');

    // Baris 3: Header kolom transaksi
    hRange.setValues([HEADERS]);
    hRange.setFontWeight('bold').setBackground('#059669').setFontColor('#ffffff');
    sheet.setFrozenRows(3);
  }
}

function buildRowMap_(sheet) {
  var lastRow = sheet.getLastRow();
  var map = {};
  if (lastRow < 4) return map;
  var ids = sheet.getRange(4, 1, lastRow - 3, 1).getValues();
  for (var i = 0; i < ids.length; i++) {
    var id = String(ids[i][0] || '').trim();
    if (id) map[id] = i + 4;
  }
  return map;
}

function normalizeRow_(row) {
  return [
    String(row.id || ''),
    String(row.date || ''),
    String(row.time || ''),
    String(row.type || ''),
    String(row.merchant || ''),
    String(row.category || ''),
    String(row.wallet || ''),
    Number(row.amount) || 0,
    String(row.source || ''),
    String(row.notes || '')
  ];
}

function jsonOut_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function doGet() {
  var info = getOrCreateSheet_();
  return jsonOut_({
    ok: true,
    action: 'ping',
    spreadsheetUrl: info.ss.getUrl(),
    spreadsheetName: info.ss.getName()
  });
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    var payload = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var action = String(payload.action || 'bulk_sync');
    var info = getOrCreateSheet_();
    var ss = info.ss;
    var sheet = info.sheet;

    if (action === 'ping') {
      return jsonOut_({
        ok: true,
        action: 'ping',
        spreadsheetUrl: ss.getUrl(),
        spreadsheetName: ss.getName(),
        totalRows: Math.max(0, sheet.getLastRow() - 3)
      });
    }

    if (action === 'sync_wallets') {
      syncWalletsSheet_(ss, payload.wallets || []);
      return jsonOut_({
        ok: true,
        action: 'sync_wallets',
        spreadsheetUrl: ss.getUrl(),
        spreadsheetName: ss.getName()
      });
    }

    if (action === 'create' || action === 'update') {
      var rowObj = payload.row || {};
      var id = String(rowObj.id || '').trim();
      if (!id) {
        return jsonOut_({ ok: false, error: 'ID transaksi kosong.' });
      }
      var rowValues = normalizeRow_(rowObj);
      var rowMap = buildRowMap_(sheet);
      if (rowMap[id]) {
        sheet.getRange(rowMap[id], 1, 1, HEADERS.length).setValues([rowValues]);
      } else {
        var targetRow = Math.max(4, sheet.getLastRow() + 1);
        sheet.getRange(targetRow, 1, 1, HEADERS.length).setValues([rowValues]);
        sheet.getRange(targetRow, 8).setNumberFormat('#,##0');
      }
      return jsonOut_({
        ok: true,
        action: action,
        id: id,
        spreadsheetUrl: ss.getUrl(),
        spreadsheetName: ss.getName()
      });
    }

    if (action === 'delete') {
      var delId = String(payload.id || '').trim();
      var delMap = buildRowMap_(sheet);
      if (delId && delMap[delId]) {
        sheet.deleteRow(delMap[delId]);
      }
      return jsonOut_({
        ok: true,
        action: 'delete',
        id: delId,
        spreadsheetUrl: ss.getUrl(),
        spreadsheetName: ss.getName()
      });
    }

    // Default: bulk_sync (upsert berbasis ID unik agar tidak membuat baris ganda)
    var rows = Array.isArray(payload.rows) ? payload.rows : [];
    var existingMap = buildRowMap_(sheet);
    var toAppend = [];

    for (var i = 0; i < rows.length; i++) {
      var item = rows[i];
      if (!item || !item.id) continue;
      var vals = normalizeRow_(item);
      var existingRow = existingMap[String(item.id).trim()];
      if (existingRow) {
        sheet.getRange(existingRow, 1, 1, HEADERS.length).setValues([vals]);
      } else {
        toAppend.push(vals);
      }
    }

    if (toAppend.length > 0) {
      var startRow = Math.max(4, sheet.getLastRow() + 1);
      sheet.getRange(startRow, 1, toAppend.length, HEADERS.length).setValues(toAppend);
      sheet.getRange(startRow, 8, toAppend.length, 1).setNumberFormat('#,##0');
    }

    if (Array.isArray(payload.wallets)) {
      syncWalletsSheet_(ss, payload.wallets);
    }

    return jsonOut_({
      ok: true,
      action: 'bulk_sync',
      synced: rows.length,
      spreadsheetUrl: ss.getUrl(),
      spreadsheetName: ss.getName()
    });
  } catch (err) {
    return jsonOut_({ ok: false, error: String(err && err.message ? err.message : err) });
  } finally {
    lock.releaseLock();
  }
}`;

  function buildSpreadsheetRowObj(t) {
    const cat = getCategory(t.category, t.type);
    const w = state.wallets.find((x) => x.id === t.walletId);
    const toW = t.toWalletId ? state.wallets.find((x) => x.id === t.toWalletId) : null;
    const walletLabel = t.type === 'transfer'
      ? `${w?.name || 'Dompet'} → ${toW?.name || 'Dompet'}`
      : (w?.name || '');
    return {
      id: t.id,
      date: t.date || '',
      time: t.time || '',
      type: t.type === 'income' ? 'Pemasukan' : t.type === 'expense' ? 'Pengeluaran' : 'Transfer',
      merchant: t.merchant || '',
      category: cat.name || '',
      wallet: walletLabel,
      amount: Number(t.amount) || 0,
      source: t.source === 'scan' ? 'Struk AI' : 'Manual',
      notes: t.notes || ''
    };
  }

  function buildSpreadsheetRows(txs) {
    return txs.map((t) => {
      const o = buildSpreadsheetRowObj(t);
      const signedAmt = t.type === 'expense' ? -Math.abs(o.amount) : o.amount;
      return [o.date, o.time, o.type, o.merchant, o.category, o.wallet, signedAmt, o.source, o.notes];
    });
  }

  function validateSheetsWebAppUrl(rawUrl) {
    const url = String(rawUrl || '').trim();
    if (!url) {
      return { ok: false, message: 'Masukkan Web App URL dari Google Apps Script terlebih dahulu.' };
    }
    if (/docs\.google\.com\/spreadsheets/i.test(url)) {
      return {
        ok: false,
        message: 'Ini adalah link spreadsheet biasa (docs.google.com/spreadsheets). Yang dibutuhkan adalah Web App URL (https://script.google.com/macros/s/.../exec) dari menu Deploy → Web app di Apps Script.'
      };
    }
    if (!/^https:\/\/script\.google\.com\/macros\/s\/[^/]+\/exec(\?.*)?$/i.test(url)) {
      return {
        ok: false,
        message: 'Format URL tidak valid. Pastikan URL diawali https://script.google.com/macros/s/... dan berakhiran /exec.'
      };
    }
    return { ok: true, url };
  }

  async function postToSheetsWebApp(url, payload) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(payload)
    });
    const text = await res.text();
    let json = {};
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error('Respons server Apps Script tidak valid. Pastikan akses Web App diatur ke "Anyone".');
    }
    if (!json.ok) {
      throw new Error(json.error || 'Gagal memproses permintaan di Google Sheets.');
    }
    if (json.spreadsheetUrl) state.settings.sheetsSpreadsheetUrl = json.spreadsheetUrl;
    if (json.spreadsheetName) state.settings.sheetsSpreadsheetName = json.spreadsheetName;
    state.settings.sheetsLastSyncAt = new Date().toISOString();
    return json;
  }

  function formatLastSyncLabel(iso) {
    if (!iso) return 'Belum pernah';
    try {
      const d = new Date(iso);
      return `${d.toLocaleDateString('id-ID', { day: '2-digit', month: 'short' })} ${d.toTimeString().slice(0, 5)}`;
    } catch {
      return 'Baru saja';
    }
  }

  let isFlushingSheets = false;
  async function enqueueAndSyncSheets(syncOp) {
    const url = (state?.settings?.sheetsWebhookUrl || '').trim();
    if (!url || !syncOp) return;
    if (!Array.isArray(state.settings.sheetsPendingQueue)) {
      state.settings.sheetsPendingQueue = [];
    }
    const item = {
      action: syncOp.action,
      id: syncOp.id || syncOp.tx?.id || '',
      row: syncOp.tx ? buildSpreadsheetRowObj(syncOp.tx) : undefined,
      wallets: syncOp.action === 'sync_wallets' ? state.wallets : undefined,
      queuedAt: Date.now()
    };
    state.settings.sheetsPendingQueue.push(item);
    await DB.saveState(state);
    flushPendingSheetsQueue(false);
  }

  async function flushPendingSheetsQueue(showFeedback = false) {
    if (isFlushingSheets) return;
    const url = (state?.settings?.sheetsWebhookUrl || '').trim();
    const queue = state?.settings?.sheetsPendingQueue || [];
    if (!url || queue.length === 0) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      if (showFeedback) showToast('Sedang offline. Perubahan disimpan di antrean & otomatis dikirim saat online.');
      render();
      return;
    }

    isFlushingSheets = true;
    try {
      while (state.settings.sheetsPendingQueue.length > 0) {
        const nextItem = state.settings.sheetsPendingQueue[0];
        const payload = nextItem.action === 'delete'
          ? { action: 'delete', id: nextItem.id }
          : nextItem.action === 'sync_wallets'
            ? { action: 'sync_wallets', wallets: nextItem.wallets || state.wallets }
            : { action: nextItem.action, row: nextItem.row };
        await postToSheetsWebApp(url, payload);
        state.settings.sheetsPendingQueue.shift();
        await DB.saveState(state);
      }
      if (showFeedback) showToast('Antrean Google Sheets berhasil disinkronkan!');
      render();
    } catch {
      await DB.saveState(state);
      render();
    } finally {
      isFlushingSheets = false;
    }
  }

  async function syncAllToGoogleSheets(showFeedback = true) {
    const url = (state?.settings?.sheetsWebhookUrl || '').trim();
    if (!url) {
      if (showFeedback) showToast('Masukkan Web App URL Google Apps Script terlebih dahulu.');
      return false;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      if (showFeedback) showToast('Kamu sedang offline. Coba lagi saat terhubung ke internet.');
      return false;
    }
    const sorted = [...state.transactions].sort((a, b) => (a.date + (a.time || '')).localeCompare(b.date + (b.time || '')));
    const rows = sorted.map(buildSpreadsheetRowObj);
    try {
      await postToSheetsWebApp(url, { action: 'bulk_sync', rows, wallets: state.wallets });
      state.settings.sheetsPendingQueue = [];
      await DB.saveState(state);
      render();
      if (showFeedback) showToast(`✓ ${rows.length} transaksi tersinkron ke Google Sheets!`);
      return true;
    } catch (err) {
      if (showFeedback) showToast(err.message || 'Gagal sinkron ke Google Sheets.');
      render();
      return false;
    }
  }

  function openModal(html) {
    const backdrop = $('#modalBackdrop');
    const sheet = $('#modalSheet');
    sheet.innerHTML = `<div class="sheet-handle"></div>${html}`;
    backdrop.classList.add('open');
  }

  function closeModal() {
    $('#modalBackdrop').classList.remove('open');
    $('#modalSheet').classList.remove('tutorial-sheet');
  }

  function syncAndroidWidgetBalance() {
    try {
      if (global.StrukKuAndroid && typeof global.StrukKuAndroid.updateBalance === 'function' && state) {
        const balances = DB.computeWalletBalances(state);
        const total = Object.values(balances).reduce((s, v) => s + v, 0);
        global.StrukKuAndroid.updateBalance(formatMoney(total));
      }
    } catch {}
  }

  // ==================== RENDER VIEWS ====================
  function render() {
    updateHeader();
    syncAndroidWidgetBalance();
    const main = $('#appMain');
    const navEl = $('.bottom-nav');
    if (widgetMode.active) {
      if (navEl) navEl.classList.add('hidden');
      main.innerHTML = renderQuickWidgetView();
      bindQuickWidgetEvents();
      return;
    }
    if (navEl) navEl.classList.remove('hidden');
    if (activeTab === 'home') main.innerHTML = renderHomeView();
    else if (activeTab === 'history') main.innerHTML = renderHistoryView();
    else if (activeTab === 'analytics') main.innerHTML = renderAnalyticsView();
    else if (activeTab === 'settings') main.innerHTML = renderSettingsView();
    bindViewEvents();
  }

  function renderTxRow(tx) {
    const cat = getCategory(tx.category, tx.type);
    const wallet = state.wallets.find((w) => w.id === tx.walletId);
    const toWallet = tx.toWalletId ? state.wallets.find((w) => w.id === tx.toWalletId) : null;
    const prefix = tx.type === 'income' ? '+' : tx.type === 'expense' ? '-' : '';
    const subLabel = tx.type === 'transfer'
      ? `${wallet?.name || 'Dompet'} → ${toWallet?.name || 'Dompet'}`
      : `${cat.short} • ${wallet?.name || 'Dompet'}${tx.items?.length ? ` • ${tx.items.length} item` : ''}`;

    return `
      <div class="tx-item" data-tx-id="${esc(tx.id)}">
        <div class="tx-icon" style="background:${cat.bg};color:${cat.color}">
          ${iconSvg(cat.icon, 20)}
        </div>
        <div class="tx-body">
          <div class="tx-title">
            <span>${esc(tx.merchant || cat.name)}</span>
            ${tx.source === 'scan' ? '<span class="tx-badge">Struk AI</span>' : ''}
          </div>
          <div class="tx-meta">${esc(subLabel)}</div>
        </div>
        <div class="tx-right">
          <div class="tx-amount ${tx.type}">${prefix}${formatMoney(tx.amount)}</div>
          <div class="tx-date-mini">${esc(formatDateID(tx.date))}</div>
        </div>
      </div>`;
  }

  function renderHomeView() {
    const balances = DB.computeWalletBalances(state);
    const totalBalance = Object.values(balances).reduce((s, v) => s + v, 0);
    const monthTxs = getMonthTransactions(selectedMonth);
    const monthIncome = monthTxs.filter((t) => t.type === 'income').reduce((s, t) => s + t.amount, 0);
    const monthExpense = monthTxs.filter((t) => t.type === 'expense').reduce((s, t) => s + t.amount, 0);

    // Budget summary (top 2 highest usage)
    const expByCat = {};
    monthTxs.filter((t) => t.type === 'expense').forEach((t) => {
      expByCat[t.category] = (expByCat[t.category] || 0) + t.amount;
    });
    const budgetAlerts = state.budgets
      .map((b) => {
        const spent = expByCat[b.category] || 0;
        const pct = b.limit > 0 ? Math.round((spent / b.limit) * 100) : 0;
        return { ...b, spent, pct };
      })
      .sort((a, b) => b.pct - a.pct)
      .slice(0, 2);

    // Unpaid recurring bills for selectedMonth
    const unpaidBills = state.recurring.filter((r) => r.lastPaidMonth !== selectedMonth);

    return `
      <!-- Hero Balance Card -->
      <section class="hero-card">
        <div class="hero-top">
          <span>Total Saldo Bersih</span>
          <button id="btnTogglePrivacy" class="hero-eye" title="Sembunyikan/Tampilkan Saldo">
            ${state.settings.hideBalances
              ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/></svg>'
              : '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>'}
          </button>
        </div>
        <div class="hero-balance">${formatMoney(totalBalance)}</div>
        <div class="hero-stats">
          <div class="hero-stat">
            <div class="hero-stat-label">↓ Pemasukan (${esc(selectedMonth.slice(5))}/${esc(selectedMonth.slice(2, 4))})</div>
            <div class="hero-stat-val">${formatMoney(monthIncome)}</div>
          </div>
          <div class="hero-stat">
            <div class="hero-stat-label">↑ Pengeluaran (${esc(selectedMonth.slice(5))}/${esc(selectedMonth.slice(2, 4))})</div>
            <div class="hero-stat-val">${formatMoney(monthExpense)}</div>
          </div>
        </div>
      </section>

      ${!isStandaloneMode() && !installBannerDismissed ? `
        <div class="install-banner">
          <div class="install-banner-left">
            <img src="./icons/icon-192.png" alt="StrukKu" class="install-banner-icon" />
            <div class="install-banner-text">
              <strong>Pasang StrukKu di Layar Utama</strong>
              <span>${deferredInstallPrompt ? 'Akses instan 1-ketukan seperti aplikasi native.' : isIOSDevice() ? 'Tambah ke Home Screen iPhone biar lebih cepat & layar penuh.' : 'Buka lebih cepat & bisa dipakai offline di HP.'}</span>
            </div>
          </div>
          <div class="install-banner-actions">
            <button id="btnHomeInstall" class="btn btn-primary btn-sm">${deferredInstallPrompt ? 'Install' : 'Caranya'}</button>
            <button id="btnDismissInstall" class="banner-dismiss" title="Tutup" aria-label="Tutup">&times;</button>
          </div>
        </div>` : ''}

      ${state.isDemo ? `
        <div class="info-banner">
          <div>
            <strong>Mode Data Contoh</strong>
            <span>Data simulasi aktif agar grafik &amp; fitur langsung terlihat.</span>
          </div>
          <button id="btnClearDemo" class="banner-btn">Mulai Kosong</button>
        </div>` : ''}

      <!-- Quick Actions -->
      <section class="quick-grid">
        <button class="quick-btn" data-action="scan">
          <div class="quick-icon" style="background:var(--primary-soft);color:var(--primary)">${iconSvg('camera', 20)}</div>
          <span>Foto Struk</span>
        </button>
        <button class="quick-btn" data-action="income">
          <div class="quick-icon" style="background:var(--income-soft);color:var(--income)">${iconSvg('plus-circle', 20)}</div>
          <span>Pemasukan</span>
        </button>
        <button class="quick-btn" data-action="expense">
          <div class="quick-icon" style="background:var(--expense-soft);color:var(--expense)">${iconSvg('receipt', 20)}</div>
          <span>Pengeluaran</span>
        </button>
        <button class="quick-btn" data-action="transfer">
          <div class="quick-icon" style="background:var(--info-soft);color:var(--info)">${iconSvg('arrow-left-right', 20)}</div>
          <span>Transfer</span>
        </button>
      </section>

      <!-- Wallets -->
      <section>
        <div class="section-head">
          <span class="section-title">Dompet &amp; Rekening</span>
          <button class="link-btn" data-nav="settings">+ Kelola</button>
        </div>
        <div class="wallets-scroll">
          ${state.wallets.map((w) => `
            <div class="wallet-chip">
              <div class="wallet-chip-top">
                <span class="wallet-dot" style="background:${w.color}">${iconSvg(w.icon, 14)}</span>
                <span>${esc(w.name)}</span>
              </div>
              <div class="wallet-chip-bal">${formatMoney(balances[w.id] || 0)}</div>
            </div>`).join('')}
        </div>
      </section>

      ${unpaidBills.length > 0 ? `
        <section>
          <div class="section-head">
            <span class="section-title">Tagihan Rutin Bulan Ini</span>
            <button class="link-btn" data-nav="settings">Atur</button>
          </div>
          <div class="tx-list">
            ${unpaidBills.slice(0, 2).map((bill) => `
              <div class="card" style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:11px 13px;">
                <div>
                  <div style="font-weight:700;font-size:13.5px">${esc(bill.name)}</div>
                  <div style="font-size:12px;color:var(--text-muted)">Jatuh tempo tgl ${bill.dueDay} • ${formatMoney(bill.amount)}</div>
                </div>
                <button class="btn btn-primary btn-sm" data-pay-bill="${esc(bill.id)}">Catat Bayar</button>
              </div>`).join('')}
          </div>
        </section>` : ''}

      ${budgetAlerts.length > 0 ? `
        <section>
          <div class="section-head">
            <span class="section-title">Pantauan Anggaran</span>
            <button class="link-btn" id="btnSeeBudgets">Lihat Semua</button>
          </div>
          <div class="tx-list">
            ${budgetAlerts.map((b) => {
              const cat = getCategory(b.category, 'expense');
              const barColor = b.pct >= 100 ? 'var(--expense)' : b.pct >= 75 ? 'var(--warning)' : 'var(--primary)';
              return `
                <div class="progress-item">
                  <div class="progress-top">
                    <span style="font-weight:700;font-size:13px">${esc(cat.name)}</span>
                    <span style="font-weight:800;font-size:12px;color:${barColor}">${b.pct}%</span>
                  </div>
                  <div class="progress-track">
                    <div class="progress-fill" style="width:${Math.min(100, b.pct)}%;background:${barColor}"></div>
                  </div>
                  <div class="progress-sub">
                    <span>Terpakai ${formatMoney(b.spent)}</span>
                    <span>Batas ${formatMoney(b.limit)}</span>
                  </div>
                </div>`;
            }).join('')}
          </div>
        </section>` : ''}

      <!-- Recent Transactions -->
      <section>
        <div class="section-head">
          <span class="section-title">Transaksi Terbaru</span>
          <button class="link-btn" data-nav="history">Lihat Semua</button>
        </div>
        ${monthTxs.length === 0
          ? `<div class="card empty-state">Belum ada transaksi di ${esc(formatMonthLabel(selectedMonth))}.<br/>Ketuk tombol kamera <b>Scan Struk</b> di bawah untuk mulai!</div>`
          : `<div class="tx-list">${monthTxs.slice(0, 6).map(renderTxRow).join('')}</div>`}
      </section>
    `;
  }

  function formatCalShort(amount) {
    const n = Math.abs(Number(amount) || 0);
    if (n === 0) return '';
    if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, '').replace('.', ',')}jt`;
    if (n >= 1e3) return `${Math.round(n / 1e3)}rb`;
    return String(n);
  }

  function renderCalendarSection() {
    const [year, month] = selectedMonth.split('-').map(Number);
    const daysInMonth = new Date(year, month, 0).getDate();
    // Monday = 0 ... Sunday = 6
    const firstWeekday = (new Date(year, month - 1, 1).getDay() + 6) % 7;
    const today = todayISO();

    if (!selectedCalendarDate || !selectedCalendarDate.startsWith(selectedMonth)) {
      selectedCalendarDate = today.startsWith(selectedMonth) ? today : `${selectedMonth}-01`;
    }

    // Aggregate daily income & expense (initialBalance / saldo_awal is excluded)
    const monthTxs = getMonthTransactions(selectedMonth);
    const dayStats = {};
    monthTxs.forEach((t) => {
      if (!t.date) return;
      if (!dayStats[t.date]) dayStats[t.date] = { income: 0, expense: 0, list: [] };
      if (t.type === 'income') dayStats[t.date].income += Number(t.amount) || 0;
      else if (t.type === 'expense') dayStats[t.date].expense += Number(t.amount) || 0;
      dayStats[t.date].list.push(t);
    });

    const cells = [];
    for (let i = 0; i < firstWeekday; i++) {
      cells.push('<div class="cal-day empty" aria-hidden="true"></div>');
    }
    for (let d = 1; d <= daysInMonth; d++) {
      const iso = `${selectedMonth}-${String(d).padStart(2, '0')}`;
      const st = dayStats[iso];
      const isToday = iso === today;
      const isSel = iso === selectedCalendarDate;
      const inLabel = st && st.income > 0 ? `+${formatCalShort(st.income)}` : '';
      const outLabel = st && st.expense > 0 ? `-${formatCalShort(st.expense)}` : '';
      cells.push(`
        <button type="button" class="cal-day ${isToday ? 'today' : ''} ${isSel ? 'selected' : ''}" data-cal-date="${iso}">
          <span class="cal-num">${d}</span>
          ${inLabel ? `<span class="cal-amt in">${inLabel}</span>` : ''}
          ${outLabel ? `<span class="cal-amt out">${outLabel}</span>` : ''}
        </button>
      `);
    }

    const selData = dayStats[selectedCalendarDate] || { income: 0, expense: 0, list: [] };
    const selNet = selData.income - selData.expense;

    return `
      <div class="calendar-layout">
        <div class="calendar-card">
          <div class="section-head" style="margin-bottom:10px;">
            <button id="btnCalPrevMonth" type="button" class="btn btn-secondary btn-sm">‹ Prev</button>
            <span class="section-title">${esc(formatMonthLabel(selectedMonth))}</span>
            <button id="btnCalNextMonth" type="button" class="btn btn-secondary btn-sm">Next ›</button>
          </div>
          <div class="calendar-weekdays">
            <span>Sen</span><span>Sel</span><span>Rab</span><span>Kam</span><span>Jum</span><span>Sab</span><span>Min</span>
          </div>
          <div class="calendar-grid">
            ${cells.join('')}
          </div>
        </div>

        <div class="calendar-card">
          <div class="section-head" style="margin-bottom:8px;">
            <span class="section-title">${esc(formatDateID(selectedCalendarDate))}</span>
            <span style="font-size:11.5px;color:var(--text-muted);">${esc(selectedCalendarDate)}</span>
          </div>
          <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:6px;text-align:center;padding:8px;background:var(--surface-2);border-radius:12px;margin-bottom:10px;">
            <div>
              <div style="font-size:10.5px;color:var(--text-muted)">Masuk</div>
              <div style="font-size:12.5px;font-weight:800;color:var(--income)">${formatMoney(selData.income, true)}</div>
            </div>
            <div>
              <div style="font-size:10.5px;color:var(--text-muted)">Keluar</div>
              <div style="font-size:12.5px;font-weight:800;color:var(--expense)">${formatMoney(selData.expense, true)}</div>
            </div>
            <div>
              <div style="font-size:10.5px;color:var(--text-muted)">Selisih</div>
              <div style="font-size:12.5px;font-weight:800;color:${selNet >= 0 ? 'var(--primary)' : 'var(--expense)'}">${selNet >= 0 ? '+' : ''}${formatMoney(selNet, true)}</div>
            </div>
          </div>

          <button id="btnAddOnCalDate" type="button" class="btn btn-primary btn-sm" style="width:100%;margin-bottom:10px;">
            + Tambah Transaksi di Tanggal Ini
          </button>

          ${selData.list.length === 0
            ? '<div class="empty-state" style="padding:18px 10px;">Belum ada transaksi di tanggal ini.</div>'
            : `<div class="tx-list">${selData.list.map(renderTxRow).join('')}</div>`}
        </div>
      </div>
    `;
  }

  function renderHistoryView() {
    const modeTabs = `
      <div class="seg-tabs" style="grid-template-columns:1fr 1fr;">
        <button type="button" class="seg-tab ${historyViewMode === 'list' ? 'active' : ''}" data-history-mode="list">Daftar Transaksi</button>
        <button type="button" class="seg-tab ${historyViewMode === 'calendar' ? 'active' : ''}" data-history-mode="calendar">Kalender Bulanan</button>
      </div>
    `;

    if (historyViewMode === 'calendar') {
      return `${modeTabs}${renderCalendarSection()}`;
    }

    let txs = getMonthTransactions(selectedMonth);
    if (historyFilter.type === 'receipt') {
      txs = txs.filter((t) => t.source === 'scan' || t.hasReceipt);
    } else if (historyFilter.type !== 'all') {
      txs = txs.filter((t) => t.type === historyFilter.type);
    }
    if (historyFilter.walletId !== 'all') {
      txs = txs.filter((t) => t.walletId === historyFilter.walletId || t.toWalletId === historyFilter.walletId);
    }
    if (historyFilter.q.trim()) {
      const q = historyFilter.q.trim().toLowerCase();
      txs = txs.filter((t) => {
        const cat = getCategory(t.category, t.type);
        const itemText = (t.items || []).map((i) => i.name).join(' ').toLowerCase();
        return (
          (t.merchant || '').toLowerCase().includes(q) ||
          (t.notes || '').toLowerCase().includes(q) ||
          cat.name.toLowerCase().includes(q) ||
          itemText.includes(q)
        );
      });
    }

    const totalIn = txs.filter((t) => t.type === 'income').reduce((s, t) => s + t.amount, 0);
    const totalOut = txs.filter((t) => t.type === 'expense').reduce((s, t) => s + t.amount, 0);
    const net = totalIn - totalOut;

    // Group by date
    const groups = {};
    txs.forEach((t) => {
      const key = t.date || 'Lainnya';
      if (!groups[key]) groups[key] = [];
      groups[key].push(t);
    });
    const sortedDates = Object.keys(groups).sort((a, b) => b.localeCompare(a));

    return `
      ${modeTabs}
      <div class="search-box">
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="var(--text-muted)" stroke-width="2"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
        <input id="historySearch" type="search" placeholder="Cari toko, item struk, atau catatan..." value="${esc(historyFilter.q)}" />
      </div>

      <div class="chips-row">
        ${[
          ['all', 'Semua'],
          ['expense', 'Pengeluaran'],
          ['income', 'Pemasukan'],
          ['transfer', 'Transfer'],
          ['receipt', 'Scan Struk']
        ].map(([val, label]) => `
          <button class="chip ${historyFilter.type === val ? 'active' : ''}" data-filter-type="${val}">${label}</button>`).join('')}
      </div>

      <div style="display:flex;gap:8px;align-items:center;">
        <select id="historyWalletFilter" class="form-select" style="padding:8px 10px;font-size:12.5px;">
          <option value="all">Semua Dompet</option>
          ${state.wallets.map((w) => `<option value="${esc(w.id)}" ${historyFilter.walletId === w.id ? 'selected' : ''}>${esc(w.name)}</option>`).join('')}
        </select>
        <button id="btnLiveExcel" class="btn btn-primary btn-sm" style="white-space:nowrap;">
          Tabel Live ${!getTutorialState().seenLiveTable ? '<span class="new-badge" style="margin-left:2px;">Baru</span>' : ''}
        </button>
        <button id="btnExportCsv" class="btn btn-secondary btn-sm" style="white-space:nowrap;">${iconSvg('download', 14)} CSV</button>
      </div>

      <div class="card" style="display:grid;grid-template-columns:repeat(3,1fr);gap:6px;text-align:center;padding:11px 8px;">
        <div>
          <div style="font-size:11px;color:var(--text-muted)">Masuk</div>
          <div style="font-size:13px;font-weight:800;color:var(--income)">${formatMoney(totalIn, true)}</div>
        </div>
        <div>
          <div style="font-size:11px;color:var(--text-muted)">Keluar</div>
          <div style="font-size:13px;font-weight:800;color:var(--expense)">${formatMoney(totalOut, true)}</div>
        </div>
        <div>
          <div style="font-size:11px;color:var(--text-muted)">Selisih</div>
          <div style="font-size:13px;font-weight:800;color:${net >= 0 ? 'var(--primary)' : 'var(--expense)'}">${net >= 0 ? '+' : ''}${formatMoney(net, true)}</div>
        </div>
      </div>

      ${sortedDates.length === 0
        ? `<div class="card empty-state">Tidak ada transaksi yang cocok dengan filter ini.</div>`
        : sortedDates.map((dateKey) => {
            const list = groups[dateKey];
            const dayOut = list.filter((t) => t.type === 'expense').reduce((s, t) => s + t.amount, 0);
            const dayIn = list.filter((t) => t.type === 'income').reduce((s, t) => s + t.amount, 0);
            const dayNet = dayIn - dayOut;
            return `
              <div>
                <div class="tx-group-head">
                  <span>${esc(formatDateID(dateKey))}</span>
                  <span>${dayNet >= 0 ? '+' : ''}${formatMoney(dayNet)}</span>
                </div>
                <div class="tx-list">${list.map(renderTxRow).join('')}</div>
              </div>`;
          }).join('')}
    `;
  }

  function renderAnalyticsView() {
    return `
      <div class="seg-tabs">
        <button class="seg-tab ${activeAnalyticsSubTab === 'report' ? 'active' : ''}" data-subtab="report">Laporan</button>
        <button class="seg-tab ${activeAnalyticsSubTab === 'budget' ? 'active' : ''}" data-subtab="budget">Anggaran</button>
        <button class="seg-tab ${activeAnalyticsSubTab === 'goals' ? 'active' : ''}" data-subtab="goals">Target</button>
      </div>
      ${activeAnalyticsSubTab === 'report' ? renderReportSubTab() : ''}
      ${activeAnalyticsSubTab === 'budget' ? renderBudgetSubTab() : ''}
      ${activeAnalyticsSubTab === 'goals' ? renderGoalsSubTab() : ''}
    `;
  }

  function renderReportSubTab() {
    const monthTxs = getMonthTransactions(selectedMonth);
    const totalIn = monthTxs.filter((t) => t.type === 'income').reduce((s, t) => s + t.amount, 0);
    const totalOut = monthTxs.filter((t) => t.type === 'expense').reduce((s, t) => s + t.amount, 0);
    const savingsRate = totalIn > 0 ? Math.round(((totalIn - totalOut) / totalIn) * 100) : 0;

    // Average daily spend in selected month
    const [y, m] = selectedMonth.split('-').map(Number);
    const today = new Date();
    const isCurrentMonth = selectedMonth === currentMonthKey();
    const daysElapsed = isCurrentMonth ? Math.max(1, today.getDate()) : new Date(y, m, 0).getDate();
    const avgDaily = Math.round(totalOut / daysElapsed);

    // Category breakdown
    const catTotals = {};
    monthTxs.filter((t) => t.type === 'expense').forEach((t) => {
      catTotals[t.category] = (catTotals[t.category] || 0) + t.amount;
    });
    const segments = Object.entries(catTotals)
      .map(([catId, amount]) => {
        const cat = getCategory(catId, 'expense');
        return { id: catId, name: cat.name, color: cat.color, amount };
      })
      .sort((a, b) => b.amount - a.amount);

    // 6-month trend
    const shortMonths = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
    const monthsData = [];
    for (let i = 5; i >= 0; i--) {
      const mk = shiftMonth(selectedMonth, -i);
      const txs = getMonthTransactions(mk);
      const inc = txs.filter((t) => t.type === 'income').reduce((s, t) => s + t.amount, 0);
      const exp = txs.filter((t) => t.type === 'expense').reduce((s, t) => s + t.amount, 0);
      const mm = Number(mk.slice(5, 7));
      monthsData.push({ key: mk, label: formatMonthLabel(mk), short: shortMonths[mm - 1], income: inc, expense: exp });
    }

    // Smart insight text
    let insightText = 'Catat transaksi rutin atau scan struk belanja untuk melihat analisis kebiasaan keuanganmu.';
    if (totalOut > 0 && segments.length > 0) {
      const top = segments[0];
      const topPct = Math.round((top.amount / totalOut) * 100);
      if (savingsRate >= 30) {
        insightText = `Keuangan sangat sehat! Rasio tabunganmu ${savingsRate}% bulan ini. Pengeluaran terbesar ada di ${top.name} (${topPct}%).`;
      } else if (savingsRate >= 10) {
        insightText = `Arus kas positif (${savingsRate}% tersimpan). Pos terbesar bulan ini adalah ${top.name} sebesar ${formatMoney(top.amount)}.`;
      } else if (totalIn > 0) {
        insightText = `Perhatian: Pengeluaran hampir menyamai atau melebihi pemasukan. Coba evaluasi pos ${top.name} (${topPct}% dari total keluar).`;
      } else {
        insightText = `Pos pengeluaran terbesar bulan ini adalah ${top.name} (${topPct}%). Jangan lupa catat pemasukanmu juga!`;
      }
    }

    const topExpenses = monthTxs
      .filter((t) => t.type === 'expense')
      .sort((a, b) => b.amount - a.amount)
      .slice(0, 5);

    return `
      <div class="kpi-grid">
        <div class="kpi-box">
          <div class="kpi-label">Rasio Tabungan</div>
          <div class="kpi-val" style="color:${savingsRate >= 20 ? 'var(--income)' : savingsRate >= 0 ? 'var(--warning)' : 'var(--expense)'}">${savingsRate}%</div>
        </div>
        <div class="kpi-box">
          <div class="kpi-label">Rata-rata / Hari</div>
          <div class="kpi-val">${formatMoney(avgDaily, true)}</div>
        </div>
      </div>

      <div class="card" style="background:var(--primary-soft);border-color:color-mix(in srgb,var(--primary) 25%,transparent);">
        <div style="font-size:12px;font-weight:800;color:var(--primary);margin-bottom:4px;">Insight Keuangan</div>
        <div style="font-size:13px;">${esc(insightText)}</div>
      </div>

      <div class="card">
        <div class="section-head"><span class="section-title">Pengeluaran per Kategori</span></div>
        ${Charts.renderDonutChart(segments, totalOut, state.settings.hideBalances)}
      </div>

      <div class="card">
        <div class="section-head"><span class="section-title">Arus Kas 6 Bulan Terakhir</span></div>
        ${Charts.renderCashflowChart(monthsData, state.settings.hideBalances)}
      </div>

      <div class="card">
        <div class="section-head"><span class="section-title">Pengeluaran Terbesar</span></div>
        ${topExpenses.length === 0
          ? '<div class="empty-chart">Belum ada pengeluaran bulan ini.</div>'
          : `<div class="tx-list">${topExpenses.map(renderTxRow).join('')}</div>`}
      </div>
    `;
  }

  function renderBudgetSubTab() {
    const monthTxs = getMonthTransactions(selectedMonth);
    const expByCat = {};
    monthTxs.filter((t) => t.type === 'expense').forEach((t) => {
      expByCat[t.category] = (expByCat[t.category] || 0) + t.amount;
    });

    const totalLimit = state.budgets.reduce((s, b) => s + b.limit, 0);
    const totalSpentInBudgets = state.budgets.reduce((s, b) => s + (expByCat[b.category] || 0), 0);

    return `
      <div class="card" style="display:flex;align-items:center;justify-content:space-between;gap:10px;">
        <div>
          <div style="font-size:12px;color:var(--text-muted)">Total Anggaran Bulanan</div>
          <div style="font-size:18px;font-weight:800">${formatMoney(totalSpentInBudgets)} <span style="font-size:12px;font-weight:600;color:var(--text-muted)">/ ${formatMoney(totalLimit)}</span></div>
        </div>
        <button id="btnAddBudget" class="btn btn-primary btn-sm">+ Atur</button>
      </div>

      ${state.budgets.length === 0
        ? '<div class="card empty-state">Belum ada anggaran kategori. Ketuk <b>+ Atur</b> untuk membatasi pengeluaran bulananmu.</div>'
        : `<div class="tx-list">
            ${state.budgets.map((b) => {
              const cat = getCategory(b.category, 'expense');
              const spent = expByCat[b.category] || 0;
              const pct = b.limit > 0 ? Math.round((spent / b.limit) * 100) : 0;
              const remain = b.limit - spent;
              const barColor = pct >= 100 ? 'var(--expense)' : pct >= 75 ? 'var(--warning)' : 'var(--primary)';
              return `
                <div class="progress-item">
                  <div class="progress-top">
                    <div style="display:flex;align-items:center;gap:8px;">
                      <span class="wallet-dot" style="background:${cat.color}">${iconSvg(cat.icon, 14)}</span>
                      <span style="font-weight:700;font-size:13.5px">${esc(cat.name)}</span>
                    </div>
                    <button class="link-btn" style="color:var(--expense)" data-del-budget="${esc(b.id)}">Hapus</button>
                  </div>
                  <div class="progress-track">
                    <div class="progress-fill" style="width:${Math.min(100, pct)}%;background:${barColor}"></div>
                  </div>
                  <div class="progress-sub">
                    <span>Terpakai ${formatMoney(spent)} (${pct}%)</span>
                    <span style="color:${remain < 0 ? 'var(--expense)' : 'var(--text-muted)'};font-weight:700">
                      ${remain >= 0 ? `Sisa ${formatMoney(remain)}` : `Lebih ${formatMoney(Math.abs(remain))}`}
                    </span>
                  </div>
                </div>`;
            }).join('')}
          </div>`}
    `;
  }

  function renderGoalsSubTab() {
    return `
      <div class="section-head">
        <span class="section-title">Target Tabungan</span>
        <button id="btnAddGoal" class="btn btn-primary btn-sm">+ Target Baru</button>
      </div>

      ${state.goals.length === 0
        ? '<div class="card empty-state">Belum ada target tabungan. Buat target seperti Dana Darurat, Gadget, atau Liburan!</div>'
        : `<div class="tx-list">
            ${state.goals.map((g) => {
              const pct = g.target > 0 ? Math.min(100, Math.round((g.current / g.target) * 100)) : 0;
              return `
                <div class="progress-item">
                  <div class="progress-top">
                    <div>
                      <div style="font-weight:800;font-size:14.5px">${esc(g.name)}</div>
                      <div style="font-size:11.5px;color:var(--text-muted)">Target tgl: ${esc(g.deadline || '-')}</div>
                    </div>
                    <div style="display:flex;gap:6px;">
                      <button class="btn btn-primary btn-sm" data-deposit-goal="${esc(g.id)}">+ Nabung</button>
                      <button class="btn btn-secondary btn-sm" data-del-goal="${esc(g.id)}" title="Hapus">${iconSvg('trash', 14)}</button>
                    </div>
                  </div>
                  <div class="progress-track">
                    <div class="progress-fill" style="width:${pct}%;background:${g.color || 'var(--primary)'}"></div>
                  </div>
                  <div class="progress-sub">
                    <span>Terkumpul <b>${formatMoney(g.current)}</b> (${pct}%)</span>
                    <span>Target ${formatMoney(g.target)}</span>
                  </div>
                </div>`;
            }).join('')}
          </div>`}
    `;
  }

  function renderSettingsView() {
    const balances = DB.computeWalletBalances(state);
    const aiReady = proxyStatus.available || !proxyStatus.checked;
    const quotaText = proxyStatus.dailyLimit
      ? `Kuota harian otomatis: <b>${proxyStatus.dailyLimit}x scan/hari</b> per perangkat.`
      : 'Didukung server AI terkelola yang selalu aktif otomatis.';

    return `
      <!-- AI Scan Status (Managed Automatically — No API Key Needed) -->
      <section class="card">
        <div class="section-head">
          <span class="section-title">Scan Struk AI</span>
          <span class="tx-badge">${aiReady ? '✓ Aktif Otomatis' : 'Offline'}</span>
        </div>
        <div class="ai-status-box" style="margin-bottom:10px;">
          <strong>${aiReady ? 'Siap Pakai Tanpa Pengaturan' : 'Koneksi Server AI Sedang Dicek'}</strong><br/>
          Kamu bisa langsung memfoto struk belanja &amp; AI akan membaca toko, rincian item, diskon, hingga total bayar secara otomatis. ${quotaText}
        </div>
        <div class="btn-row">
          <button id="btnTestApi" class="btn btn-secondary btn-sm" style="width:100%">Cek Status AI</button>
          <a href="./tutorial.html" class="btn btn-primary btn-sm" style="width:100%;text-decoration:none;">Video Tutorial</a>
        </div>
        <div id="apiTestStatus" style="font-size:12px;margin-top:8px;"></div>
      </section>

      <!-- Wallets Management -->
      <section class="card">
        <div class="section-head">
          <span class="section-title">Kelola Dompet / Rekening</span>
          <button id="btnAddWallet" class="link-btn">+ Tambah</button>
        </div>
        <div>
          ${state.wallets.map((w) => `
            <div class="setting-row">
              <div style="display:flex;align-items:center;gap:9px;">
                <span class="wallet-dot" style="background:${w.color}">${iconSvg(w.icon, 14)}</span>
                <div>
                  <div style="font-weight:700;font-size:13.5px">${esc(w.name)}</div>
                  <div style="font-size:12px;color:var(--text-muted)">Saldo: ${formatMoney(balances[w.id] || 0)} • Awal: ${formatMoney(w.initialBalance || 0)}</div>
                </div>
              </div>
              <div style="display:flex;align-items:center;gap:8px;">
                <button class="link-btn" data-edit-wallet="${esc(w.id)}">Saldo Awal</button>
                ${state.wallets.length > 1
                  ? `<button class="link-btn" style="color:var(--expense)" data-del-wallet="${esc(w.id)}">Hapus</button>`
                  : ''}
              </div>
            </div>`).join('')}
        </div>
      </section>

      <!-- Recurring Bills -->
      <section class="card">
        <div class="section-head">
          <span class="section-title">Tagihan Rutin Bulanan</span>
          <button id="btnAddRecurring" class="link-btn">+ Tambah</button>
        </div>
        ${state.recurring.length === 0
          ? '<div style="font-size:12.5px;color:var(--text-muted)">Belum ada pengingat tagihan rutin.</div>'
          : state.recurring.map((r) => {
              const paid = r.lastPaidMonth === selectedMonth;
              return `
                <div class="setting-row">
                  <div>
                    <div style="font-weight:700;font-size:13.5px">${esc(r.name)}</div>
                    <div style="font-size:12px;color:var(--text-muted)">Tgl ${r.dueDay} • ${formatMoney(r.amount)}</div>
                  </div>
                  <div style="display:flex;align-items:center;gap:6px;">
                    ${paid
                      ? '<span class="tx-badge">Lunas</span>'
                      : `<button class="btn btn-primary btn-sm" data-pay-bill="${esc(r.id)}">Bayar</button>`}
                    <button class="link-btn" style="color:var(--expense)" data-del-recurring="${esc(r.id)}">Hapus</button>
                  </div>
                </div>`;
            }).join('')}
      </section>

      <!-- Preferences -->
      <section class="card">
        <div class="section-head"><span class="section-title">Tampilan &amp; Privasi</span></div>
        <div class="setting-row">
          <div>
            <div style="font-weight:700;font-size:13.5px">Mode Gelap (Dark Mode)</div>
            <div style="font-size:12px;color:var(--text-muted)">Nyaman dipakai malam hari</div>
          </div>
          <button id="switchDark" class="switch ${state.settings.darkMode ? 'on' : ''}" aria-label="Mode Gelap"></button>
        </div>
        <div class="setting-row">
          <div>
            <div style="font-weight:700;font-size:13.5px">Sembunyikan Nominal Saldo</div>
            <div style="font-size:12px;color:var(--text-muted)">Lindungi privasi di tempat umum</div>
          </div>
          <button id="switchPrivacy" class="switch ${state.settings.hideBalances ? 'on' : ''}" aria-label="Sembunyikan Saldo"></button>
        </div>
      </section>

      <!-- Panduan & Tutorial Interaktif -->
      <section class="card" style="display:flex;align-items:center;justify-content:space-between;gap:12px;">
        <div>
          <div style="font-weight:800;font-size:14.5px;display:flex;align-items:center;gap:6px;">
            Panduan &amp; Tutorial
          </div>
          <div style="font-size:12px;color:var(--text-muted);margin-top:2px;">
            Cara pakai Tabel Live, hubungkan Google Sheets pribadi, &amp; tanya jawab kendala.
          </div>
        </div>
        <button id="btnOpenTutorialMenu" class="btn btn-primary btn-sm" style="white-space:nowrap;">Buka Panduan</button>
      </section>

      <!-- Google Sheets Live Sync -->
      <section class="card" id="sheetsSyncCard">
        ${(() => {
          const tut = getTutorialState();
          const hasUrl = Boolean((state.settings.sheetsWebhookUrl || '').trim());
          const pendingCount = Array.isArray(state.settings.sheetsPendingQueue) ? state.settings.sheetsPendingQueue.length : 0;
          const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
          const statusClass = !hasUrl ? '' : (isOffline ? 'offline' : (pendingCount > 0 ? 'pending' : 'connected'));
          const statusText = !hasUrl
            ? 'Belum terhubung'
            : (isOffline ? 'Offline' : (pendingCount > 0 ? `Menunggu sinkronisasi (${pendingCount})` : 'Terhubung Live'));

          return `
            <div class="section-head" style="flex-wrap:wrap;gap:6px;">
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                <span class="section-title">Sinkronisasi Google Sheets (Live)</span>
                ${!tut.seenSheets ? '<span class="new-badge">Baru</span>' : ''}
              </div>
              <div style="display:flex;align-items:center;gap:6px;">
                <span class="status-pill ${statusClass}">${statusText}</span>
                <button id="btnOpenSheetsTutorial" type="button" class="link-btn" style="font-size:12px;">Lihat Tutorial</button>
              </div>
            </div>

            <p style="font-size:12.5px;color:var(--text-muted);margin:0 0 12px;">
              Data tersimpan langsung di <b>Google Drive pribadi masing-masing</b> (tidak dikirim ke server pengembang), sehingga data antar pengguna tetap privat dan tidak pernah tercampur.
            </p>

            ${hasUrl ? `
              <div class="ai-status-box" style="margin-bottom:12px;">
                <div style="font-weight:800;font-size:13px;">${esc(state.settings.sheetsSpreadsheetName || 'Spreadsheet Pribadi Terhubung')}</div>
                <div style="font-size:12px;color:var(--text-muted);margin-top:3px;">
                  Sinkron terakhir: <b>${esc(formatLastSyncLabel(state.settings.sheetsLastSyncAt))}</b>
                  ${pendingCount > 0 ? ` • Antrean pending: <b>${pendingCount}</b>` : ''}
                </div>
              </div>

              <div class="setting-row" style="padding:4px 0 10px;border:none;">
                <div>
                  <div style="font-weight:700;font-size:13px">Auto-Sync Setiap Input Transaksi</div>
                  <div style="font-size:11.5px;color:var(--text-muted)">Otomatis kirim saat tambah, edit, hapus, &amp; scan struk</div>
                </div>
                <button id="switchSheetsSync" class="switch ${state.settings.sheetsAutoSync ? 'on' : ''}" aria-label="Auto-Sync Google Sheets"></button>
              </div>

              <div class="btn-row" style="margin-bottom:8px;">
                ${state.settings.sheetsSpreadsheetUrl
                  ? `<a href="${esc(state.settings.sheetsSpreadsheetUrl)}" target="_blank" rel="noopener" class="btn btn-primary btn-sm" style="width:100%;text-decoration:none;">Buka Spreadsheet Saya</a>`
                  : `<button id="btnSyncAllSheets" class="btn btn-primary btn-sm" style="width:100%">Sync Ulang Semua</button>`}
                <button id="btnSyncAllSheets2" class="btn btn-secondary btn-sm" style="width:100%">${pendingCount > 0 ? `Sync Antrean (${pendingCount})` : 'Sync Ulang Semua'}</button>
              </div>

              <div class="btn-row" style="margin-bottom:8px;">
                <button id="btnToggleChangeSheetsUrl" type="button" class="btn btn-secondary btn-sm" style="width:100%">Ganti URL</button>
                <button id="btnDisconnectSheets" type="button" class="btn btn-danger btn-sm" style="width:100%">Putuskan Koneksi</button>
              </div>

              <div id="sheetsUrlEditWrap" class="hidden" style="margin-top:8px;">
                <div class="form-group">
                  <label class="form-label" for="inputSheetsUrl">Web App URL Baru</label>
                  <input id="inputSheetsUrl" type="url" class="form-input" placeholder="https://script.google.com/macros/s/.../exec" value="${esc(state.settings.sheetsWebhookUrl || '')}" />
                </div>
                <button id="btnSaveSheets" class="btn btn-primary btn-sm" style="width:100%">Simpan &amp; Sync</button>
              </div>
            ` : `
              ${SHEET_TEMPLATE_COPY_URL ? `
                <div class="stepper-card" style="padding:12px;margin-bottom:10px;">
                  <div style="font-weight:800;font-size:13px;margin-bottom:6px;">Cara Mudah (Tanpa Salin Kode)</div>
                  <ol style="margin:0 0 10px 18px;padding:0;font-size:12px;color:var(--text-muted);line-height:1.5;">
                    <li>Ketuk <b>Buat Spreadsheet Baru</b> untuk menggandakan template ke Google Drive kamu.</li>
                    <li>Buka <b>Extensions → Apps Script → Deploy → New deployment → Web app</b> (<i>Execute as:</i> <b>Me</b>, <i>Who has access:</i> <b>Anyone</b>).</li>
                    <li>Tempel <b>Web App URL</b> di bawah lalu ketuk <b>Simpan &amp; Sync</b>.</li>
                  </ol>
                  <a href="${esc(SHEET_TEMPLATE_COPY_URL)}" target="_blank" rel="noopener" class="btn btn-primary btn-sm" style="width:100%;text-decoration:none;">Buat Spreadsheet Baru</a>
                </div>
              ` : ''}

              <details class="accordion-box" ${!SHEET_TEMPLATE_COPY_URL ? 'open' : ''}>
                <summary>Pasang manual di spreadsheet sendiri</summary>
                <div class="accordion-body">
                  <ol style="margin:0 0 10px 18px;padding:0;">
                    <li>Buka <a href="https://sheets.new" target="_blank" rel="noopener" style="color:var(--primary);font-weight:700;">sheets.new</a> untuk membuat spreadsheet kosong (atau buka spreadsheet lama milikmu).</li>
                    <li>Klik <b>Extensions → Apps Script</b>, hapus isi bawaan, lalu tempel kode hasil tombol <b>Salin Kode Script</b> di bawah.</li>
                    <li>Klik <b>Deploy → New deployment → Web app</b> (<i>Execute as:</i> <b>Me</b>, <i>Who has access:</i> <b>Anyone</b>) → salin <b>Web App URL</b>.</li>
                  </ol>
                  <div class="btn-row">
                    <a href="https://sheets.new" target="_blank" rel="noopener" class="btn btn-secondary btn-sm" style="width:100%;text-decoration:none;">Buka sheets.new</a>
                    <button id="btnCopyAppsScript" type="button" class="btn btn-secondary btn-sm" style="width:100%">Salin Kode Script</button>
                  </div>
                </div>
              </details>

              <div class="form-group" style="margin-top:10px;">
                <label class="form-label" for="inputSheetsUrl">Tempel Web App URL (berakhiran /exec)</label>
                <input id="inputSheetsUrl" type="url" class="form-input" placeholder="https://script.google.com/macros/s/.../exec" value="" />
              </div>
              <button id="btnSaveSheets" class="btn btn-primary btn-sm" style="width:100%">Simpan &amp; Sync</button>
            `}
            <div id="sheetsSyncFeedback" style="font-size:12px;margin-top:8px;"></div>
          `;
        })()}
      </section>

      <!-- Widget & Pintasan Catat Cepat -->
      <section class="card">
        <div class="section-head">
          <span class="section-title">Widget &amp; Pintasan Catat Cepat</span>
          <span class="tx-badge">Akses Instan</span>
        </div>
        <p style="font-size:12.5px;color:var(--text-muted);margin:0 0 10px;">
          Catat pengeluaran/pemasukan atau scan struk langsung tanpa membuka dashboard penuh. Tekan lama ikon <b>StrukKu</b> di layar utama HP untuk pintasan cepat, atau salin link di bawah:
        </p>
        <div style="display:flex;flex-direction:column;gap:7px;margin-bottom:10px;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
            <span style="font-size:12.5px;font-weight:700;">Link Catat Pengeluaran</span>
            <div style="display:flex;gap:6px;">
              <button type="button" class="btn btn-secondary btn-sm" data-open-widget="pengeluaran">Coba</button>
              <button type="button" class="btn btn-primary btn-sm" data-copy-widget="pengeluaran">Salin Link</button>
            </div>
          </div>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
            <span style="font-size:12.5px;font-weight:700;">Link Catat Pemasukan</span>
            <div style="display:flex;gap:6px;">
              <button type="button" class="btn btn-secondary btn-sm" data-open-widget="pemasukan">Coba</button>
              <button type="button" class="btn btn-primary btn-sm" data-copy-widget="pemasukan">Salin Link</button>
            </div>
          </div>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
            <span style="font-size:12.5px;font-weight:700;">Link Scan Struk AI</span>
            <div style="display:flex;gap:6px;">
              <button type="button" class="btn btn-secondary btn-sm" data-open-widget="scan">Coba</button>
              <button type="button" class="btn btn-primary btn-sm" data-copy-widget="scan">Salin Link</button>
            </div>
          </div>
        </div>
        <details class="accordion-box" style="margin-bottom:0;">
          <summary>Cara pasang pintasan di layar utama HP (3 langkah)</summary>
          <div class="accordion-body">
            <ol style="margin:0 0 0 18px;padding:0;">
              <li>Salin salah satu link cepat di atas (atau cukup tekan lama ikon <b>StrukKu</b> yang sudah terpasang di layar utama).</li>
              <li>Buka link tersebut di browser HP (Chrome Android / Safari iPhone).</li>
              <li>Pilih <b>Tambahkan ke Layar Utama / Add to Home Screen</b> agar muncul sebagai ikon catat instan terpisah.</li>
            </ol>
          </div>
        </details>
      </section>

      <!-- PWA Install & Data Backup -->
      <section class="card">
        <div class="section-head"><span class="section-title">Aplikasi Mobile (PWA) &amp; Data</span></div>
        <div class="btn-row" style="margin-bottom:10px;">
          <button id="btnInstallPwa" class="btn btn-primary btn-sm" style="width:100%">
            ${isStandaloneMode() ? '✓ Sudah Terpasang' : deferredInstallPrompt ? 'Install ke Layar Utama' : 'Cara Install di HP'}
          </button>
          <button id="btnShareSettings" class="btn btn-secondary btn-sm" style="width:100%">Bagikan Aplikasi</button>
        </div>
        <div class="btn-row" style="margin-bottom:8px;">
          <button id="btnBackupJson" class="btn btn-secondary btn-sm" style="width:100%">${iconSvg('download', 14)} Backup JSON</button>
          <button id="btnRestoreJson" class="btn btn-secondary btn-sm" style="width:100%">${iconSvg('upload', 14)} Restore JSON</button>
        </div>
        <div class="btn-row">
          <button id="btnLoadDemo" class="btn btn-secondary btn-sm" style="width:100%">Muat Data Demo</button>
          <button id="btnResetAll" class="btn btn-danger btn-sm" style="width:100%">Reset Kosong</button>
        </div>
      </section>
    `;
  }

  // ==================== SCAN STRUK FLOW ====================
  function openScanModal() {
    scanSession = { imageDataUrl: null, base64: null, mimeType: 'image/jpeg', loading: false, error: '', result: null };
    renderScanModal();
  }

  function renderScanModal() {
    const s = scanSession;

    if (!s.imageDataUrl && !s.result) {
      openModal(`
        <div class="sheet-header">
          <div class="sheet-title">Scan Struk Otomatis AI</div>
          <button class="close-btn" id="btnCloseModal">&times;</button>
        </div>

        <div class="scan-dropzone">
          <div style="width:56px;height:56px;border-radius:18px;background:linear-gradient(135deg,#047857,#10b981);color:#fff;display:flex;align-items:center;justify-content:center;box-shadow:0 8px 20px rgba(5,150,105,0.32);">
            ${iconSvg('camera', 26)}
          </div>
          <div style="font-weight:800;font-size:16px;">Foto Struk atau Pilih dari Galeri</div>
          <div style="font-size:12.5px;color:var(--text-muted);max-width:300px;">
            AI akan membaca nama toko, tanggal, daftar item, diskon/pajak, dan total bayar secara otomatis.
          </div>
          <div class="btn-row" style="width:100%;margin-top:6px;">
            <button id="btnPickCamera" class="btn btn-primary">${iconSvg('camera', 17)} Kamera</button>
            <button id="btnPickGallery" class="btn btn-secondary">Galeri Foto</button>
          </div>
        </div>

        <div style="margin-top:11px;font-size:12px;color:var(--primary);font-weight:700;text-align:center;">
          ✓ AI Scan Aktif &amp; Siap Pakai${proxyStatus.dailyLimit ? ` • Hingga ${proxyStatus.dailyLimit}x/hari` : ''}
        </div>

        <div style="margin-top:14px;">
          <div class="form-label">Atau Coba Simulasi Scan Struk Contoh:</div>
          <div class="chips-row">
            ${Gemini.SAMPLE_RECEIPTS.map((sr, idx) => `
              <button class="chip" data-demo-scan="${idx}">${esc(sr.label)}</button>`).join('')}
          </div>
        </div>
      `);

      $('#btnCloseModal').onclick = closeModal;
      $('#btnPickCamera').onclick = () => $('#inputCameraFile').click();
      $('#btnPickGallery').onclick = () => $('#inputGalleryFile').click();
      const quickApi = $('#btnScanQuickApi');
      if (quickApi) {
        quickApi.onclick = () => {
          closeModal();
          activeTab = 'settings';
          render();
        };
      }
      $$('[data-demo-scan]').forEach((btn) => {
        btn.onclick = () => runDemoScan(Number(btn.dataset.demoScan));
      });
      return;
    }

    if (s.loading) {
      openModal(`
        <div class="sheet-header">
          <div class="sheet-title">Menganalisis Struk...</div>
          <button class="close-btn" id="btnCloseModal">&times;</button>
        </div>
        <div class="scan-preview-box">
          <img src="${s.imageDataUrl}" alt="Preview Struk" />
          <div class="scan-laser"></div>
          <div class="scan-overlay-status">
            <div class="spinner"></div>
            <span>Gemini AI sedang membaca struk...</span>
          </div>
        </div>
        <p style="text-align:center;font-size:12.5px;color:var(--text-muted);margin-top:12px;">
          Mendeteksi toko, rincian item, pajak, dan total pembayaran...
        </p>
      `);
      $('#btnCloseModal').onclick = closeModal;
      return;
    }

    // Review & Save Form (works after AI scan OR fallback manual with photo)
    const r = s.result || {
      merchant: '',
      date: todayISO(),
      time: new Date().toTimeString().slice(0, 5),
      total: 0,
      category: 'food',
      paymentMethod: 'cash',
      items: [],
      notes: '',
      confidence: 0
    };

    const matchedWallet =
      state.wallets.find((w) => w.type === r.paymentMethod) || state.wallets[0];

    openModal(`
      <div class="sheet-header">
        <div class="sheet-title">Konfirmasi Hasil Struk</div>
        <button class="close-btn" id="btnCloseModal">&times;</button>
      </div>

      ${s.error ? `
        <div class="info-banner" style="margin-bottom:12px;">
          <div>
            <strong>${s.error === 'NO_API_KEY' ? 'Server AI Sedang Tidak Tersedia' : 'Kendala Pembacaan AI'}</strong>
            <span>${esc(s.error === 'NO_API_KEY' ? 'Foto struk tetap tersimpan! Kamu bisa isi nominal di bawah atau coba foto ulang beberapa saat lagi.' : s.error)}</span>
          </div>
        </div>` : `
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;">
          <span class="tx-badge">✓ AI Selesai (${r.confidence}% yakin${typeof r.remainingQuota === 'number' ? ` • Sisa ${r.remainingQuota}x` : ''})</span>
          <button class="link-btn" id="btnRescan">Foto Ulang</button>
        </div>`}

      ${s.imageDataUrl ? `
        <div class="scan-preview-box" style="max-height:175px;margin-bottom:12px;">
          <img src="${s.imageDataUrl}" alt="Struk" style="max-height:175px;" />
        </div>` : ''}

      <form id="formScanSave">
        <div class="form-group">
          <label class="form-label">Total Pengeluaran</label>
          <div class="amount-input-wrap">
            <span class="amount-prefix">Rp</span>
            <input id="scanTotal" type="text" inputmode="numeric" class="amount-big-input" value="${r.total ? r.total.toLocaleString('id-ID') : ''}" placeholder="0" required />
          </div>
        </div>

        <div class="form-group">
          <label class="form-label">Nama Toko / Merchant</label>
          <input id="scanMerchant" type="text" class="form-input" value="${esc(r.merchant)}" placeholder="Contoh: Indomaret, Kopi Kenangan" required />
        </div>

        <div class="two-col">
          <div class="form-group">
            <label class="form-label">Tanggal</label>
            <input id="scanDate" type="date" class="form-input" value="${esc(r.date)}" required />
          </div>
          <div class="form-group">
            <label class="form-label">Dompet / Pembayaran</label>
            <select id="scanWallet" class="form-select">
              ${state.wallets.map((w) => `<option value="${esc(w.id)}" ${w.id === matchedWallet?.id ? 'selected' : ''}>${esc(w.name)}</option>`).join('')}
            </select>
          </div>
        </div>

        <div class="form-group">
          <label class="form-label">Kategori</label>
          <select id="scanCategory" class="form-select">
            ${EXPENSE_CATEGORIES.map((c) => `<option value="${esc(c.id)}" ${c.id === r.category ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
          </select>
        </div>

        ${r.items && r.items.length > 0 ? `
          <div class="form-group">
            <label class="form-label">Rincian Item Terbaca (${r.items.length} item)</label>
            <div class="items-box">
              ${r.items.map((it) => `
                <div class="receipt-item-row">
                  <span>${esc(it.name)} <small style="color:var(--text-muted)">x${it.qty}</small></span>
                  <b>${formatIDR(it.price)}</b>
                </div>`).join('')}
              ${r.tax ? `<div class="receipt-item-row" style="color:var(--text-muted)"><span>Pajak / PB1</span><span>${formatIDR(r.tax)}</span></div>` : ''}
              ${r.discount ? `<div class="receipt-item-row" style="color:var(--income)"><span>Diskon</span><span>-${formatIDR(r.discount)}</span></div>` : ''}
            </div>
          </div>` : ''}

        <div class="form-group">
          <label class="form-label">Catatan</label>
          <input id="scanNotes" type="text" class="form-input" value="${esc(r.notes)}" placeholder="Catatan tambahan (opsional)" />
        </div>

        <button type="submit" class="btn btn-primary">Simpan Pengeluaran</button>
      </form>
    `);

    $('#btnCloseModal').onclick = closeModal;
    const rescanBtn = $('#btnRescan');
    if (rescanBtn) rescanBtn.onclick = openScanModal;

    const totalInput = $('#scanTotal');
    totalInput.addEventListener('input', () => {
      const n = parseIDR(totalInput.value);
      totalInput.value = n ? n.toLocaleString('id-ID') : '';
    });

    $('#formScanSave').onsubmit = async (e) => {
      e.preventDefault();
      const amount = parseIDR($('#scanTotal').value);
      if (amount <= 0) {
        showToast('Masukkan nominal total pengeluaran.');
        return;
      }
      const txId = DB.uid('tx');
      const newTx = {
        id: txId,
        type: 'expense',
        amount,
        merchant: $('#scanMerchant').value.trim() || 'Struk Belanja',
        date: $('#scanDate').value || todayISO(),
        time: r.time || new Date().toTimeString().slice(0, 5),
        walletId: $('#scanWallet').value,
        category: $('#scanCategory').value,
        notes: $('#scanNotes').value.trim(),
        items: r.items || [],
        tax: r.tax || 0,
        discount: r.discount || 0,
        source: 'scan',
        hasReceipt: Boolean(s.imageDataUrl)
      };

      if (s.imageDataUrl) {
        await DB.saveReceiptImage(txId, s.imageDataUrl);
      }
      state.transactions.unshift(newTx);
      selectedMonth = newTx.date.slice(0, 7);
      closeModal();
      await persistAndRender({ action: 'create', tx: newTx });
      showToast(`Pengeluaran ${formatIDR(amount)} berhasil direkap!`);
    };
  }

  async function handlePickedReceiptFile(file) {
    if (!file) return;
    try {
      const compressed = await Gemini.compressImage(file);
      scanSession = {
        imageDataUrl: compressed.dataUrl,
        base64: compressed.base64,
        mimeType: compressed.mimeType,
        loading: true,
        error: '',
        result: null
      };
      renderScanModal();

      const parsed = await Gemini.scanReceipt(compressed.base64, compressed.mimeType, state.settings, proxyStatus);
      scanSession.loading = false;
      scanSession.result = parsed;
      renderScanModal();
    } catch (err) {
      scanSession.loading = false;
      scanSession.error = err.message || 'Gagal memproses gambar.';
      renderScanModal();
    }
  }

  function runDemoScan(index) {
    const demo = Gemini.createSampleReceiptDemo(index);
    scanSession = {
      imageDataUrl: demo.dataUrl,
      base64: null,
      mimeType: 'image/jpeg',
      loading: true,
      error: '',
      result: null
    };
    renderScanModal();
    setTimeout(() => {
      if (!scanSession) return;
      scanSession.loading = false;
      scanSession.result = demo.result;
      renderScanModal();
    }, 1100);
  }

  // ==================== MANUAL INCOME / EXPENSE / TRANSFER MODAL ====================
  function openTxFormModal(initialType = 'income', editTx = null, defaultDate = null) {
    let type = editTx ? editTx.type : initialType;
    let selectedCat = editTx ? editTx.category : (type === 'income' ? 'salary' : 'food');
    const initialDate = editTx?.date || defaultDate || todayISO();

    function renderForm() {
      const cats = type === 'income' ? INCOME_CATEGORIES : EXPENSE_CATEGORIES;
      if (type !== 'transfer' && !cats.some((c) => c.id === selectedCat)) {
        selectedCat = cats[0].id;
      }

      const title = editTx
        ? 'Edit Transaksi'
        : type === 'income' ? 'Catat Pemasukan Cepat' : type === 'expense' ? 'Catat Pengeluaran' : 'Transfer Antar Dompet';

      openModal(`
        <div class="sheet-header">
          <div class="sheet-title">${title}</div>
          <button class="close-btn" id="btnCloseModal">&times;</button>
        </div>

        ${!editTx ? `
          <div class="seg-tabs" style="margin-bottom:14px;">
            <button type="button" class="seg-tab ${type === 'income' ? 'active' : ''}" data-tx-type="income">Pemasukan</button>
            <button type="button" class="seg-tab ${type === 'expense' ? 'active' : ''}" data-tx-type="expense">Pengeluaran</button>
            <button type="button" class="seg-tab ${type === 'transfer' ? 'active' : ''}" data-tx-type="transfer">Transfer</button>
          </div>` : ''}

        <form id="formManualTx">
          <div class="form-group">
            <label class="form-label">Nominal</label>
            <div class="amount-input-wrap">
              <span class="amount-prefix">Rp</span>
              <input id="txAmount" type="text" inputmode="numeric" class="amount-big-input" value="${editTx ? editTx.amount.toLocaleString('id-ID') : ''}" placeholder="0" required autofocus />
            </div>
            <div class="quick-amounts">
              ${[25000, 50000, 100000, 500000, 1000000].map((v) => `
                <button type="button" class="quick-amt-pill" data-add-amt="${v}">+${v >= 1000000 ? '1 jt' : (v / 1000) + ' rb'}</button>`).join('')}
            </div>
          </div>

          ${type === 'transfer' ? `
            <div class="two-col">
              <div class="form-group">
                <label class="form-label">Dari Dompet</label>
                <select id="txWallet" class="form-select">
                  ${state.wallets.map((w) => `<option value="${esc(w.id)}" ${editTx?.walletId === w.id ? 'selected' : ''}>${esc(w.name)}</option>`).join('')}
                </select>
              </div>
              <div class="form-group">
                <label class="form-label">Ke Dompet</label>
                <select id="txToWallet" class="form-select">
                  ${state.wallets.map((w, i) => `<option value="${esc(w.id)}" ${(editTx ? editTx.toWalletId === w.id : i === 1) ? 'selected' : ''}>${esc(w.name)}</option>`).join('')}
                </select>
              </div>
            </div>` : `
            <div class="form-group">
              <label class="form-label">Kategori</label>
              <div class="cat-grid">
                ${cats.map((c) => `
                  <button type="button" class="cat-option ${selectedCat === c.id ? 'selected' : ''}" data-cat-id="${c.id}">
                    <span style="color:${c.color}">${iconSvg(c.icon, 18)}</span>
                    <span>${esc(c.short)}</span>
                  </button>`).join('')}
              </div>
            </div>

            <div class="two-col">
              <div class="form-group">
                <label class="form-label">${type === 'income' ? 'Sumber / Keterangan' : 'Toko / Keterangan'}</label>
                <input id="txMerchant" type="text" class="form-input" value="${esc(editTx?.merchant || '')}" placeholder="${type === 'income' ? 'Misal: Gaji, Proyek' : 'Misal: Warteg, Parkir'}" />
              </div>
              <div class="form-group">
                <label class="form-label">Dompet</label>
                <select id="txWallet" class="form-select">
                  ${state.wallets.map((w) => `<option value="${esc(w.id)}" ${editTx?.walletId === w.id ? 'selected' : ''}>${esc(w.name)}</option>`).join('')}
                </select>
              </div>
            </div>`}

          <div class="two-col">
            <div class="form-group">
              <label class="form-label">Tanggal</label>
              <input id="txDate" type="date" class="form-input" value="${esc(initialDate)}" required />
            </div>
            <div class="form-group">
              <label class="form-label">Catatan (Opsional)</label>
              <input id="txNotes" type="text" class="form-input" value="${esc(editTx?.notes || '')}" placeholder="Catatan singkat..." />
            </div>
          </div>

          <button type="submit" class="btn btn-primary">${editTx ? 'Simpan Perubahan' : 'Simpan Transaksi'}</button>
          ${editTx && editTx.type === 'income' ? `
            <button id="btnConvertToInitialBalance" type="button" class="btn btn-secondary" style="margin-top:8px;">
              Jadikan Saldo Awal Dompet (Bukan Pemasukan)
            </button>
          ` : ''}
        </form>
      `);

      $('#btnCloseModal').onclick = closeModal;
      $$('[data-tx-type]').forEach((b) => {
        b.onclick = () => {
          type = b.dataset.txType;
          renderForm();
        };
      });
      $$('[data-cat-id]').forEach((b) => {
        b.onclick = () => {
          selectedCat = b.dataset.catId;
          $$('[data-cat-id]').forEach((x) => x.classList.toggle('selected', x.dataset.catId === selectedCat));
        };
      });

      const amtInput = $('#txAmount');
      amtInput.addEventListener('input', () => {
        const n = parseIDR(amtInput.value);
        amtInput.value = n ? n.toLocaleString('id-ID') : '';
      });
      $$('[data-add-amt]').forEach((b) => {
        b.onclick = () => {
          const cur = parseIDR(amtInput.value);
          const next = cur + Number(b.dataset.addAmt);
          amtInput.value = next.toLocaleString('id-ID');
        };
      });

      $('#formManualTx').onsubmit = async (e) => {
        e.preventDefault();
        const amount = parseIDR(amtInput.value);
        if (amount <= 0) {
          showToast('Masukkan nominal yang valid.');
          return;
        }
        const walletId = $('#txWallet').value;
        const toWalletId = type === 'transfer' ? $('#txToWallet').value : undefined;
        if (type === 'transfer' && walletId === toWalletId) {
          showToast('Pilih dompet tujuan yang berbeda.');
          return;
        }
        const cat = getCategory(selectedCat, type);
        const merchant = type === 'transfer'
          ? 'Transfer Dompet'
          : ($('#txMerchant').value.trim() || cat.name);
        const date = $('#txDate').value || todayISO();
        const notes = $('#txNotes').value.trim();

        let syncOp = null;
        if (editTx) {
          Object.assign(editTx, { type, amount, category: type === 'transfer' ? 'transfer' : selectedCat, walletId, toWalletId, merchant, date, notes });
          syncOp = { action: 'update', tx: editTx };
          showToast('Transaksi diperbarui.');
        } else {
          const newTx = {
            id: DB.uid('tx'),
            type,
            amount,
            category: type === 'transfer' ? 'transfer' : selectedCat,
            walletId,
            toWalletId,
            merchant,
            date,
            time: new Date().toTimeString().slice(0, 5),
            notes,
            items: [],
            source: 'manual',
            hasReceipt: false
          };
          state.transactions.unshift(newTx);
          selectedMonth = date.slice(0, 7);
          syncOp = { action: 'create', tx: newTx };
          showToast(`${type === 'income' ? 'Pemasukan' : type === 'expense' ? 'Pengeluaran' : 'Transfer'} ${formatIDR(amount)} tersimpan!`);
        }
        closeModal();
        await persistAndRender(syncOp);
      };

      const btnConvert = $('#btnConvertToInitialBalance');
      if (btnConvert && editTx) {
        btnConvert.onclick = async () => {
          const wId = $('#txWallet')?.value || editTx.walletId;
          const wallet = state.wallets.find((w) => w.id === wId);
          if (!wallet) return;
          if (!confirm(`Pindahkan ${formatIDR(editTx.amount)} ke Saldo Awal "${wallet.name}"? Transaksi ini tidak akan lagi dihitung sebagai Pemasukan.`)) return;
          wallet.initialBalance = (Number(wallet.initialBalance) || 0) + (Number(editTx.amount) || 0);
          state.transactions = state.transactions.filter((t) => t.id !== editTx.id);
          closeModal();
          await DB.saveState(state);
          render();
          if (state?.settings?.sheetsAutoSync && state?.settings?.sheetsWebhookUrl) {
            await enqueueAndSyncSheets({ action: 'delete', id: editTx.id });
            await enqueueAndSyncSheets({ action: 'sync_wallets' });
          }
          showToast(`Berhasil! Dipindahkan ke Saldo Awal ${wallet.name}.`);
        };
      }
    }

    renderForm();
  }

  // ==================== TRANSACTION DETAIL MODAL ====================
  async function openTxDetailModal(txId) {
    const tx = state.transactions.find((t) => t.id === txId);
    if (!tx) return;
    const cat = getCategory(tx.category, tx.type);
    const wallet = state.wallets.find((w) => w.id === tx.walletId);
    const toWallet = tx.toWalletId ? state.wallets.find((w) => w.id === tx.toWalletId) : null;
    const receiptImg = tx.hasReceipt ? await DB.getReceiptImage(tx.id) : null;

    openModal(`
      <div class="sheet-header">
        <div class="sheet-title">Detail Transaksi</div>
        <button class="close-btn" id="btnCloseModal">&times;</button>
      </div>

      <div style="text-align:center;margin-bottom:14px;">
        <div class="tx-icon" style="background:${cat.bg};color:${cat.color};margin:0 auto 8px;width:52px;height:52px;border-radius:16px;">
          ${iconSvg(cat.icon, 24)}
        </div>
        <div style="font-size:17px;font-weight:800;">${esc(tx.merchant || cat.name)}</div>
        <div class="tx-amount ${tx.type}" style="font-size:26px;margin-top:4px;">
          ${tx.type === 'income' ? '+' : tx.type === 'expense' ? '-' : ''}${formatIDR(tx.amount)}
        </div>
        <div style="font-size:12.5px;color:var(--text-muted);margin-top:2px;">
          ${esc(formatDateID(tx.date))}${tx.time ? ` • ${esc(tx.time)}` : ''} • ${esc(cat.name)}
        </div>
      </div>

      <div class="items-box" style="margin-bottom:12px;">
        <div class="receipt-item-row">
          <span style="color:var(--text-muted)">Dompet</span>
          <b>${esc(wallet?.name || '-')}${toWallet ? ` → ${esc(toWallet.name)}` : ''}</b>
        </div>
        <div class="receipt-item-row">
          <span style="color:var(--text-muted)">Sumber Input</span>
          <b>${tx.source === 'scan' ? 'Scan Foto Struk AI' : 'Input Manual'}</b>
        </div>
        ${tx.notes ? `<div class="receipt-item-row"><span style="color:var(--text-muted)">Catatan</span><b>${esc(tx.notes)}</b></div>` : ''}
      </div>

      ${tx.items && tx.items.length > 0 ? `
        <div class="form-group">
          <label class="form-label">Rincian Item Struk</label>
          <div class="items-box">
            ${tx.items.map((it) => `
              <div class="receipt-item-row">
                <span>${esc(it.name)} <small style="color:var(--text-muted)">x${it.qty}</small></span>
                <b>${formatIDR(it.price)}</b>
              </div>`).join('')}
            ${tx.tax ? `<div class="receipt-item-row" style="color:var(--text-muted)"><span>Pajak / PB1</span><span>${formatIDR(tx.tax)}</span></div>` : ''}
            ${tx.discount ? `<div class="receipt-item-row" style="color:var(--income)"><span>Diskon</span><span>-${formatIDR(tx.discount)}</span></div>` : ''}
          </div>
        </div>` : ''}

      ${receiptImg ? `
        <div class="form-group">
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;">
            <label class="form-label" style="margin:0;">Foto Struk Tersimpan</label>
            <button id="btnDownloadReceipt" type="button" class="link-btn" style="display:inline-flex;align-items:center;gap:4px;">
              ${iconSvg('download', 14)} Download Foto
            </button>
          </div>
          <div class="scan-preview-box" style="max-height:300px;">
            <img src="${receiptImg}" alt="Foto Struk" style="max-height:300px;" />
          </div>
        </div>` : ''}

      <div class="btn-row">
        <button id="btnEditTx" class="btn btn-secondary">Edit</button>
        <button id="btnDeleteTx" class="btn btn-danger">Hapus</button>
      </div>
    `);

    $('#btnCloseModal').onclick = closeModal;
    const btnDlReceipt = $('#btnDownloadReceipt');
    if (btnDlReceipt && receiptImg) {
      btnDlReceipt.onclick = () => {
        const safeName = (tx.merchant || 'Nota').replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-|-$/g, '');
        const a = document.createElement('a');
        a.href = receiptImg;
        a.download = `Struk-${safeName}-${tx.date || todayISO()}.jpg`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        showToast('Foto nota berhasil diunduh!');
      };
    }
    $('#btnEditTx').onclick = () => openTxFormModal(tx.type, tx);
    $('#btnDeleteTx').onclick = async () => {
      if (!confirm('Hapus transaksi ini?')) return;
      state.transactions = state.transactions.filter((t) => t.id !== tx.id);
      if (tx.hasReceipt) await DB.deleteReceiptImage(tx.id);
      closeModal();
      await persistAndRender({ action: 'delete', id: tx.id });
      showToast('Transaksi dihapus.');
    };
  }

  // ==================== SECONDARY MODALS (Budget, Goal, Wallet, Bill) ====================
  function openBudgetModal() {
    openModal(`
      <div class="sheet-header">
        <div class="sheet-title">Atur Anggaran Bulanan</div>
        <button class="close-btn" id="btnCloseModal">&times;</button>
      </div>
      <form id="formBudget">
        <div class="form-group">
          <label class="form-label">Kategori Pengeluaran</label>
          <select id="bgCat" class="form-select">
            ${EXPENSE_CATEGORIES.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}
          </select>
        </div>
        <div class="form-group">
          <label class="form-label">Batas Maksimal / Bulan (Rp)</label>
          <input id="bgLimit" type="text" inputmode="numeric" class="form-input" placeholder="1.000.000" required />
        </div>
        <button type="submit" class="btn btn-primary">Simpan Anggaran</button>
      </form>
    `);
    $('#btnCloseModal').onclick = closeModal;
    const lim = $('#bgLimit');
    lim.addEventListener('input', () => {
      const n = parseIDR(lim.value);
      lim.value = n ? n.toLocaleString('id-ID') : '';
    });
    $('#formBudget').onsubmit = async (e) => {
      e.preventDefault();
      const category = $('#bgCat').value;
      const limit = parseIDR(lim.value);
      if (limit <= 0) return showToast('Masukkan batas anggaran.');
      const existing = state.budgets.find((b) => b.category === category);
      if (existing) existing.limit = limit;
      else state.budgets.push({ id: DB.uid('bg'), category, limit });
      closeModal();
      await persistAndRender();
      showToast('Anggaran disimpan!');
    };
  }

  function openGoalModal() {
    openModal(`
      <div class="sheet-header">
        <div class="sheet-title">Buat Target Tabungan</div>
        <button class="close-btn" id="btnCloseModal">&times;</button>
      </div>
      <form id="formGoal">
        <div class="form-group">
          <label class="form-label">Nama Target</label>
          <input id="glName" type="text" class="form-input" placeholder="Misal: Dana Darurat, Beli Laptop" required />
        </div>
        <div class="two-col">
          <div class="form-group">
            <label class="form-label">Target Nominal (Rp)</label>
            <input id="glTarget" type="text" inputmode="numeric" class="form-input" placeholder="5.000.000" required />
          </div>
          <div class="form-group">
            <label class="form-label">Sudah Terkumpul</label>
            <input id="glCurrent" type="text" inputmode="numeric" class="form-input" placeholder="0" />
          </div>
        </div>
        <div class="form-group">
          <label class="form-label">Target Tanggal</label>
          <input id="glDate" type="date" class="form-input" />
        </div>
        <button type="submit" class="btn btn-primary">Simpan Target</button>
      </form>
    `);
    $('#btnCloseModal').onclick = closeModal;
    ['#glTarget', '#glCurrent'].forEach((sel) => {
      const inp = $(sel);
      inp.addEventListener('input', () => {
        const n = parseIDR(inp.value);
        inp.value = n ? n.toLocaleString('id-ID') : '';
      });
    });
    $('#formGoal').onsubmit = async (e) => {
      e.preventDefault();
      const name = $('#glName').value.trim();
      const target = parseIDR($('#glTarget').value);
      const current = parseIDR($('#glCurrent').value);
      if (!name || target <= 0) return showToast('Lengkapi nama & nominal target.');
      const colors = ['#059669', '#2563eb', '#7c3aed', '#d97706', '#db2777'];
      state.goals.push({
        id: DB.uid('gl'),
        name,
        target,
        current,
        deadline: $('#glDate').value || '',
        color: colors[state.goals.length % colors.length]
      });
      closeModal();
      await persistAndRender();
      showToast('Target tabungan dibuat!');
    };
  }

  function openDepositGoalModal(goalId) {
    const g = state.goals.find((x) => x.id === goalId);
    if (!g) return;
    openModal(`
      <div class="sheet-header">
        <div class="sheet-title">Tambah Tabungan: ${esc(g.name)}</div>
        <button class="close-btn" id="btnCloseModal">&times;</button>
      </div>
      <form id="formGoalDep">
        <div class="form-group">
          <label class="form-label">Nominal Setoran (Rp)</label>
          <input id="depAmt" type="text" inputmode="numeric" class="form-input" placeholder="250.000" required autofocus />
        </div>
        <button type="submit" class="btn btn-primary">Tambahkan ke Target</button>
      </form>
    `);
    $('#btnCloseModal').onclick = closeModal;
    const inp = $('#depAmt');
    inp.addEventListener('input', () => {
      const n = parseIDR(inp.value);
      inp.value = n ? n.toLocaleString('id-ID') : '';
    });
    $('#formGoalDep').onsubmit = async (e) => {
      e.preventDefault();
      const amt = parseIDR(inp.value);
      if (amt <= 0) return;
      g.current = (g.current || 0) + amt;
      closeModal();
      await persistAndRender();
      showToast(`+${formatIDR(amt)} ditambahkan ke ${g.name}!`);
    };
  }

  function openWalletModal(editWallet = null) {
    const isEdit = Boolean(editWallet);
    const curType = editWallet?.type || 'bank';
    const curBal = editWallet ? (Number(editWallet.initialBalance) || 0) : 0;

    openModal(`
      <div class="sheet-header">
        <div class="sheet-title">${isEdit ? 'Edit Dompet & Saldo Awal' : 'Tambah Dompet / Rekening'}</div>
        <button class="close-btn" id="btnCloseModal">&times;</button>
      </div>
      <form id="formWallet">
        <div class="form-group">
          <label class="form-label">Nama Dompet / Bank</label>
          <input id="wlName" type="text" class="form-input" value="${esc(editWallet?.name || '')}" placeholder="Misal: BCA, GoPay, Dana, Dompet Saku" required />
        </div>
        <div class="two-col">
          <div class="form-group">
            <label class="form-label">Jenis</label>
            <select id="wlType" class="form-select">
              <option value="bank" ${curType === 'bank' ? 'selected' : ''}>Rekening Bank</option>
              <option value="ewallet" ${curType === 'ewallet' ? 'selected' : ''}>E-Wallet / QRIS</option>
              <option value="cash" ${curType === 'cash' ? 'selected' : ''}>Tunai</option>
              <option value="card" ${curType === 'card' ? 'selected' : ''}>Kartu Kredit</option>
            </select>
          </div>
          <div class="form-group">
            <label class="form-label">Saldo Awal (Rp)</label>
            <input id="wlBal" type="text" inputmode="numeric" class="form-input" value="${curBal ? curBal.toLocaleString('id-ID') : ''}" placeholder="0" />
          </div>
        </div>
        <p style="font-size:12px;color:var(--text-muted);margin:0 0 12px;">
          <b>Catatan:</b> Saldo Awal tidak dihitung sebagai Pemasukan di Beranda, Analitik, Kalender, maupun total Pemasukan Google Sheets.
        </p>
        <button type="submit" class="btn btn-primary">${isEdit ? 'Simpan Perubahan' : 'Simpan Dompet'}</button>
      </form>
    `);
    $('#btnCloseModal').onclick = closeModal;
    const bal = $('#wlBal');
    bal.addEventListener('input', () => {
      const n = parseIDR(bal.value);
      bal.value = n ? n.toLocaleString('id-ID') : '';
    });
    $('#formWallet').onsubmit = async (e) => {
      e.preventDefault();
      const name = $('#wlName').value.trim();
      const type = $('#wlType').value;
      const initialBalance = parseIDR(bal.value);
      if (!name) return;
      const meta = {
        cash: { icon: 'banknote', color: '#059669' },
        bank: { icon: 'landmark', color: '#2563eb' },
        ewallet: { icon: 'smartphone', color: '#7c3aed' },
        card: { icon: 'credit-card', color: '#db2777' }
      }[type];
      if (isEdit) {
        Object.assign(editWallet, { name, type, initialBalance, ...meta });
        showToast(`Saldo awal ${name} diperbarui!`);
      } else {
        state.wallets.push({ id: DB.uid('w'), name, type, initialBalance, ...meta });
        showToast(`Dompet ${name} ditambahkan.`);
      }
      closeModal();
      await persistAndRender({ action: 'sync_wallets' });
    };
  }

  function openRecurringModal() {
    openModal(`
      <div class="sheet-header">
        <div class="sheet-title">Tambah Tagihan Rutin</div>
        <button class="close-btn" id="btnCloseModal">&times;</button>
      </div>
      <form id="formRecurring">
        <div class="form-group">
          <label class="form-label">Nama Tagihan</label>
          <input id="rcName" type="text" class="form-input" placeholder="Misal: WiFi IndiHome, Kos, Cicilan Motor" required />
        </div>
        <div class="two-col">
          <div class="form-group">
            <label class="form-label">Nominal (Rp)</label>
            <input id="rcAmt" type="text" inputmode="numeric" class="form-input" placeholder="300.000" required />
          </div>
          <div class="form-group">
            <label class="form-label">Tanggal Jatuh Tempo</label>
            <input id="rcDay" type="number" min="1" max="31" class="form-input" value="15" required />
          </div>
        </div>
        <div class="two-col">
          <div class="form-group">
            <label class="form-label">Kategori</label>
            <select id="rcCat" class="form-select">
              ${EXPENSE_CATEGORIES.map((c) => `<option value="${c.id}" ${c.id === 'bills' ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
            </select>
          </div>
          <div class="form-group">
            <label class="form-label">Dompet</label>
            <select id="rcWallet" class="form-select">
              ${state.wallets.map((w) => `<option value="${esc(w.id)}">${esc(w.name)}</option>`).join('')}
            </select>
          </div>
        </div>
        <button type="submit" class="btn btn-primary">Simpan Tagihan</button>
      </form>
    `);
    $('#btnCloseModal').onclick = closeModal;
    const amt = $('#rcAmt');
    amt.addEventListener('input', () => {
      const n = parseIDR(amt.value);
      amt.value = n ? n.toLocaleString('id-ID') : '';
    });
    $('#formRecurring').onsubmit = async (e) => {
      e.preventDefault();
      const name = $('#rcName').value.trim();
      const amount = parseIDR(amt.value);
      if (!name || amount <= 0) return;
      state.recurring.push({
        id: DB.uid('rc'),
        name,
        amount,
        dueDay: Math.min(31, Math.max(1, Number($('#rcDay').value) || 1)),
        category: $('#rcCat').value,
        walletId: $('#rcWallet').value,
        lastPaidMonth: ''
      });
      closeModal();
      await persistAndRender();
      showToast('Tagihan rutin ditambahkan!');
    };
  }

  async function payRecurringBill(billId) {
    const bill = state.recurring.find((r) => r.id === billId);
    if (!bill) return;
    bill.lastPaidMonth = selectedMonth;
    const newTx = {
      id: DB.uid('tx'),
      type: 'expense',
      amount: bill.amount,
      category: bill.category || 'bills',
      walletId: bill.walletId || state.wallets[0]?.id,
      merchant: bill.name,
      date: todayISO(),
      time: new Date().toTimeString().slice(0, 5),
      notes: `Pembayaran tagihan rutin (${formatMonthLabel(selectedMonth)})`,
      items: [],
      source: 'manual',
      hasReceipt: false
    };
    state.transactions.unshift(newTx);
    await persistAndRender({ action: 'create', tx: newTx });
    showToast(`Tagihan ${bill.name} dicatat lunas!`);
  }

  // ==================== EXPORT / BACKUP ====================
  function downloadFile(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportCsv() {
    const txs = getMonthTransactions(selectedMonth);
    const headers = ['Tanggal', 'Jam', 'Tipe', 'Toko/Keterangan', 'Kategori', 'Dompet', 'Nominal', 'Sumber', 'Catatan'];
    const rows = txs.map((t) => {
      const cat = getCategory(t.category, t.type);
      const w = state.wallets.find((x) => x.id === t.walletId);
      return [
        t.date,
        t.time || '',
        t.type,
        t.merchant || '',
        cat.name,
        w?.name || '',
        t.amount,
        t.source || 'manual',
        t.notes || ''
      ].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',');
    });
    const csv = '\uFEFF' + [headers.join(','), ...rows].join('\n');
    downloadFile(`StrukKu-${selectedMonth}.csv`, csv, 'text/csv;charset=utf-8;');
    showToast(`Export StrukKu-${selectedMonth}.csv berhasil!`);
  }

  function openLiveExcelModal() {
    if (!getTutorialState().seenLiveTable) {
      saveTutorialState({ seenLiveTable: true });
    }
    const txs = getMonthTransactions(selectedMonth);
    const rows = buildSpreadsheetRows(txs);
    const totalIn = txs.filter((t) => t.type === 'income').reduce((s, t) => s + t.amount, 0);
    const totalOut = txs.filter((t) => t.type === 'expense').reduce((s, t) => s + t.amount, 0);
    const net = totalIn - totalOut;

    openModal(`
      <div class="sheet-header">
        <div class="sheet-title">Tabel Rekapan Live (${esc(formatMonthLabel(selectedMonth))})</div>
        <div style="display:flex;align-items:center;gap:6px;">
          <button id="btnLiveTableHelp" type="button" class="help-icon-btn" title="Cara Pakai Tabel Live" aria-label="Bantuan Tabel Live">?</button>
          <button class="close-btn" id="btnCloseModal">&times;</button>
        </div>
      </div>
      <div class="card" style="display:grid;grid-template-columns:repeat(3,1fr);gap:6px;text-align:center;padding:10px 8px;margin-bottom:8px;">
        <div>
          <div style="font-size:11px;color:var(--text-muted)">Total Pemasukan</div>
          <div style="font-size:13px;font-weight:800;color:var(--income)">+${formatIDR(totalIn)}</div>
        </div>
        <div>
          <div style="font-size:11px;color:var(--text-muted)">Total Pengeluaran</div>
          <div style="font-size:13px;font-weight:800;color:var(--expense)">-${formatIDR(totalOut)}</div>
        </div>
        <div>
          <div style="font-size:11px;color:var(--text-muted)">Selisih</div>
          <div style="font-size:13px;font-weight:800;color:${net >= 0 ? 'var(--primary)' : 'var(--expense)'}">${net >= 0 ? '+' : ''}${formatIDR(net)}</div>
        </div>
      </div>
      ${rows.length === 0
        ? '<div class="empty-state">Belum ada transaksi di bulan ini.</div>'
        : `<div class="excel-table-wrap">
            <table class="excel-table">
              <thead>
                <tr>
                  <th>Tanggal</th><th>Jam</th><th>Tipe</th><th>Toko / Keterangan</th>
                  <th>Kategori</th><th>Dompet</th><th>Nominal</th><th>Sumber</th><th>Catatan</th>
                </tr>
              </thead>
              <tbody>
                ${rows.map((r) => `
                  <tr>
                    <td>${esc(r[0])}</td>
                    <td>${esc(r[1] || '-')}</td>
                    <td>${esc(r[2])}</td>
                    <td><b>${esc(r[3])}</b></td>
                    <td>${esc(r[4])}</td>
                    <td>${esc(r[5])}</td>
                    <td style="font-weight:800;color:${r[6] < 0 ? 'var(--expense)' : 'var(--income)'}">${r[6] < 0 ? '-' : '+'}${formatIDR(Math.abs(r[6]))}</td>
                    <td>${esc(r[7])}</td>
                    <td>${esc(r[8] || '-')}</td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>`}
      <div class="btn-row">
        <button id="btnModalExportCsv" class="btn btn-secondary">Download .CSV</button>
        <button id="btnModalSyncSheets" class="btn btn-primary">${state.settings.sheetsWebhookUrl ? 'Sync ke Sheets' : 'Tutup'}</button>
      </div>
    `);

    $('#btnCloseModal').onclick = closeModal;
    $('#btnLiveTableHelp').onclick = () => openTutorialModal('live');
    $('#btnModalExportCsv').onclick = exportCsv;
    $('#btnModalSyncSheets').onclick = () => {
      if (state.settings.sheetsWebhookUrl) syncAllToGoogleSheets(true);
      else closeModal();
    };
  }

  // ==================== IN-APP INTERACTIVE TUTORIAL MODAL ====================
  function openTutorialModal(initialTab = 'live') {
    let curTab = initialTab;
    const saved = getTutorialState();
    let sheetsMode = SHEET_TEMPLATE_COPY_URL ? (saved.sheetsMode || 'template') : 'manual';
    let step = Math.min(4, Math.max(1, Number(saved.sheetsStep) || 1));

    if (curTab === 'sheets' && !saved.seenSheets) {
      saveTutorialState({ seenSheets: true });
    }

    function renderTutorial() {
      const tut = getTutorialState();
      const stepDone = Boolean(tut.completedSteps?.[`s_${sheetsMode}_${step}`]);

      let bodyHtml = '';
      if (curTab === 'live') {
        bodyHtml = `
          <div class="stepper-card">
            <h3>Kapan Pakai Tabel Live vs Download CSV?</h3>
            <p style="margin:0 0 10px;">
              <b>Tabel Live</b> cocok untuk cek cepat rekapan bulanan bergaya Excel langsung di dalam aplikasi tanpa menumpuk file unduhan di HP.
              Sedangkan <b>CSV</b> cocok jika kamu ingin mengunduh file arsip untuk dibuka offline di Excel komputer.
            </p>
            <div style="font-weight:800;font-size:13px;margin-bottom:6px;color:var(--text);">Cara Pakai (3 Langkah):</div>
            <ol style="margin:0 0 12px 18px;padding:0;">
              <li>Buka tab <b>Riwayat</b> di navigasi bawah.</li>
              <li>Pilih bulan yang ingin dicek di bagian atas layar.</li>
              <li>Ketuk tombol <b>Tabel Live</b> di sebelah tombol <b>CSV</b> untuk melihat seluruh kolom &amp; ringkasan total Pemasukan, Pengeluaran, dan Selisih.</li>
            </ol>
            <button id="btnTutOpenLiveNow" type="button" class="btn btn-primary btn-sm" style="width:100%">Buka Tabel Live Sekarang</button>
          </div>

          <div class="stepper-card">
            <h3>Fitur Baru: Saldo Awal, Kalender &amp; Catat Cepat</h3>
            <ul style="margin:6px 0 0 18px;padding:0;">
              <li><b>Saldo Awal Dompet:</b> Atur di tab <b>Lainnya → Kelola Dompet → Saldo Awal</b>. Saldo awal menambah saldo dompet tapi <i>tidak dihitung sebagai Pemasukan</i>. Jika terlanjur dicatat sebagai Pemasukan, buka transaksi lalu pilih <b>Jadikan Saldo Awal Dompet</b>.</li>
              <li><b>Kalender Bulanan:</b> Di tab <b>Riwayat</b>, pilih sub-tab <b>Kalender Bulanan</b> untuk melihat pemasukan &amp; pengeluaran per tanggal serta tambah transaksi langsung di tanggal tersebut.</li>
              <li><b>Widget &amp; Pintasan Catat Cepat:</b> Tekan lama ikon StrukKu di layar utama HP atau salin link cepat di tab <b>Lainnya → Widget &amp; Pintasan Catat Cepat</b> untuk langsung mencatat tanpa membuka dashboard penuh.</li>
            </ul>
          </div>
        `;
      } else if (curTab === 'sheets') {
        let stepHtml = '';
        if (step === 1) {
          stepHtml = sheetsMode === 'template' && SHEET_TEMPLATE_COPY_URL
            ? `
              <h3>Langkah 1 — Siapkan Spreadsheet Pribadi</h3>
              <p>Ketuk tombol di bawah untuk menggandakan template resmi StrukKu langsung ke Google Drive pribadimu. Format kolom, rumus total, dan skripnya sudah terpasang otomatis.</p>
              <a href="${esc(SHEET_TEMPLATE_COPY_URL)}" target="_blank" rel="noopener" class="btn btn-primary btn-sm" style="width:100%;margin-top:8px;text-decoration:none;">Buat Spreadsheet Baru</a>
            `
            : `
              <h3>Langkah 1 — Siapkan Spreadsheet Pribadi</h3>
              <p>Buat spreadsheet kosong baru di Google Drive kamu lewat <b>sheets.new</b>, lalu salin kode Apps Script berikut agar Google Sheets bisa menerima data otomatis dari StrukKu.</p>
              <div class="btn-row" style="margin-top:8px;">
                <a href="https://sheets.new" target="_blank" rel="noopener" class="btn btn-secondary btn-sm" style="width:100%;text-decoration:none;">Buka sheets.new</a>
                <button id="btnTutCopyScript" type="button" class="btn btn-primary btn-sm" style="width:100%">Salin Kode Script</button>
              </div>
            `;
        } else if (step === 2) {
          stepHtml = `
            <h3>Langkah 2 — Aktifkan Web App di Apps Script</h3>
            <ol style="margin:6px 0 8px 18px;padding:0;">
              <li>Di Google Sheets kamu, buka menu <b>Extensions → Apps Script</b>.</li>
              ${sheetsMode === 'manual' || !SHEET_TEMPLATE_COPY_URL ? '<li>Hapus kode bawaan, tempel kode yang sudah disalin, lalu tekan simpan (ikon disket / <b>Ctrl+S</b>).</li>' : ''}
              <li>Klik tombol biru <b>Deploy → New deployment</b>.</li>
              <li>Pada ikon gerigi <i>Select type</i>, pilih <b>Web app</b>.</li>
              <li>Atur <i>Execute as:</i> <b>Me</b> dan <i>Who has access:</i> <b>Anyone</b> → klik <b>Deploy</b>.</li>
            </ol>
            <div class="callout-note">
              <b>Catatan Layar Izin Google:</b> Jika muncul peringatan <i>"Google hasn't verified this app"</i> / <i>"Aplikasi belum diverifikasi"</i>, itu <b>normal</b> karena skrip berjalan di akun Google kamu sendiri. Pilih <b>Advanced (Lanjutan) → Go to ... (unsafe) / Buka ...</b> lalu klik <b>Allow</b>.
            </div>
          `;
        } else if (step === 3) {
          stepHtml = `
            <h3>Langkah 3 — Tempel Web App URL yang Benar</h3>
            <p>Setelah klik <b>Deploy</b>, salin <b>Web App URL</b> (berakhiran <code>/exec</code>), bukan link browser spreadsheet kamu.</p>
            <div class="url-compare">
              <div class="url-example good"><b>✓ BENAR (Web App URL):</b><br/>https://script.google.com/macros/s/AKfycb.../exec</div>
              <div class="url-example bad"><b>✗ SALAH (Link Spreadsheet Biasa):</b><br/>https://docs.google.com/spreadsheets/d/.../edit</div>
            </div>
            <button id="btnTutGoUrlInput" type="button" class="btn btn-primary btn-sm" style="width:100%;margin-top:6px;">Menuju Kolom Input URL</button>
          `;
        } else {
          stepHtml = `
            <h3>Langkah 4 — Penggunaan Sehari-hari &amp; Arti Status</h3>
            <ul style="margin:6px 0 8px 18px;padding:0;">
              <li>Setiap kali kamu <b>tambah, edit, hapus, atau scan struk</b>, data otomatis terkirim ke Google Sheets milikmu.</li>
              <li>Ketuk <b>Buka Spreadsheet Saya</b> di tab Lainnya untuk langsung melihat rekapan di Google Sheets.</li>
              <li><b>Arti Badge Status:</b> <i>Terhubung Live</i> (semua aman tersinkron), <i>Menunggu sinkronisasi</i> (ada antrean saat offline), <i>Offline</i> (perangkat tidak ada internet).</li>
              <li>Gunakan <b>Sync Ulang Semua</b> jika ingin menyamakan seluruh riwayat ke spreadsheet kapan saja.</li>
            </ul>
          `;
        }

        bodyHtml = `
          ${SHEET_TEMPLATE_COPY_URL ? `
            <div class="seg-tabs" style="grid-template-columns:1fr 1fr;margin-bottom:12px;">
              <button type="button" class="seg-tab ${sheetsMode === 'template' ? 'active' : ''}" data-tut-mode="template">Cara Mudah (Template)</button>
              <button type="button" class="seg-tab ${sheetsMode === 'manual' ? 'active' : ''}" data-tut-mode="manual">Cara Manual (Salin Kode)</button>
            </div>
          ` : ''}

          <div class="stepper-progress">
            <span>Langkah ${step} dari 4</span>
            <span>${sheetsMode === 'template' && SHEET_TEMPLATE_COPY_URL ? 'Mode Template' : 'Mode Manual'}</span>
          </div>
          <div class="stepper-dots">
            ${[1, 2, 3, 4].map((n) => `<div class="stepper-dot ${n === step ? 'active' : (tut.completedSteps?.[`s_${sheetsMode}_${n}`] ? 'done' : '')}"></div>`).join('')}
          </div>

          <div class="stepper-card">
            ${stepHtml}
            <label class="check-done-row">
              <input id="chkStepDone" type="checkbox" ${stepDone ? 'checked' : ''} />
              <span>Tandai langkah ini selesai</span>
            </label>
          </div>

          <div class="btn-row">
            <button id="btnStepPrev" type="button" class="btn btn-secondary btn-sm" ${step <= 1 ? 'disabled' : ''}>← Sebelumnya</button>
            <button id="btnStepNext" type="button" class="btn btn-primary btn-sm">${step >= 4 ? 'Selesai ✓' : 'Berikutnya →'}</button>
          </div>
        `;
      } else {
        bodyHtml = `
          <details class="accordion-box" open>
            <summary>Data baru belum muncul di Google Sheets?</summary>
            <div class="accordion-body">Cek koneksi internet di HP, tunggu beberapa detik karena sinkronisasi berjalan di latar belakang, atau masuk ke tab <b>Lainnya → Sync Ulang Semua</b>.</div>
          </details>
          <details class="accordion-box">
            <summary>Muncul pesan URL tidak valid saat menyimpan?</summary>
            <div class="accordion-body">Pastikan yang ditempel adalah <b>Web App URL</b> yang diawali <code>https://script.google.com/macros/s/...</code> dan berakhiran <code>/exec</code> dari hasil <i>Deploy → Web app</i>, bukan link <code>docs.google.com/spreadsheets</code>.</div>
          </details>
          <details class="accordion-box">
            <summary>Apakah data saya aman dan tidak tercampur dengan orang lain?</summary>
            <div class="accordion-body">Sangat aman. Spreadsheet tersimpan langsung di Google Drive pribadi masing-masing pengguna, bukan di server pengembang. Tidak ada pengguna lain yang bisa melihat data kamu.</div>
          </details>
          <details class="accordion-box">
            <summary>Bagaimana jika ganti HP atau hapus cache browser?</summary>
            <div class="accordion-body">Cukup tempel kembali <b>Web App URL</b> yang sama di perangkat baru (atau pulihkan file Backup JSON). Seluruh data yang sudah tersimpan di Google Sheets tetap utuh.</div>
          </details>
          <details class="accordion-box">
            <summary>Apakah memutus koneksi menghapus transaksi saya?</summary>
            <div class="accordion-body">Tidak. Memutus koneksi hanya menghentikan pengiriman otomatis dari StrukKu — semua transaksi lokal di aplikasi maupun isi spreadsheet tetap tersimpan aman.</div>
          </details>
        `;
      }

      const backdrop = $('#modalBackdrop');
      const sheet = $('#modalSheet');
      sheet.classList.add('tutorial-sheet');
      sheet.innerHTML = `
        <div class="sheet-handle"></div>
        <div class="sheet-header">
          <div class="sheet-title">Panduan &amp; Tutorial StrukKu</div>
          <button class="close-btn" id="btnCloseModal">&times;</button>
        </div>

        <div class="seg-tabs" style="margin-bottom:14px;">
          <button type="button" class="seg-tab ${curTab === 'live' ? 'active' : ''}" data-tut-tab="live">Tabel Live</button>
          <button type="button" class="seg-tab ${curTab === 'sheets' ? 'active' : ''}" data-tut-tab="sheets">Google Sheets</button>
          <button type="button" class="seg-tab ${curTab === 'faq' ? 'active' : ''}" data-tut-tab="faq">Tanya Jawab</button>
        </div>

        ${bodyHtml}
      `;
      backdrop.classList.add('open');

      $('#btnCloseModal').onclick = closeModal;
      $$('[data-tut-tab]').forEach((b) => {
        b.onclick = () => {
          curTab = b.dataset.tutTab;
          if (curTab === 'sheets' && !getTutorialState().seenSheets) {
            saveTutorialState({ seenSheets: true });
          }
          renderTutorial();
        };
      });
      $$('[data-tut-mode]').forEach((b) => {
        b.onclick = () => {
          sheetsMode = b.dataset.tutMode;
          saveTutorialState({ sheetsMode });
          renderTutorial();
        };
      });

      const btnOpenLiveNow = $('#btnTutOpenLiveNow');
      if (btnOpenLiveNow) {
        btnOpenLiveNow.onclick = () => {
          activeTab = 'history';
          render();
          openLiveExcelModal();
        };
      }

      const btnTutCopy = $('#btnTutCopyScript');
      if (btnTutCopy) {
        btnTutCopy.onclick = async () => {
          try {
            await navigator.clipboard.writeText(APPS_SCRIPT_CODE);
            showToast('Kode Apps Script berhasil disalin!');
          } catch {
            showToast('Gagal menyalin otomatis. Salin dari tab Lainnya.');
          }
        };
      }

      const btnGoUrl = $('#btnTutGoUrlInput');
      if (btnGoUrl) {
        btnGoUrl.onclick = () => {
          closeModal();
          activeTab = 'settings';
          render();
          setTimeout(() => {
            const editWrap = $('#sheetsUrlEditWrap');
            if (editWrap) editWrap.classList.remove('hidden');
            const inp = $('#inputSheetsUrl');
            if (inp) {
              inp.scrollIntoView({ behavior: 'smooth', block: 'center' });
              inp.focus();
            }
          }, 80);
        };
      }

      const chkDone = $('#chkStepDone');
      if (chkDone) {
        chkDone.onchange = () => {
          const cur = getTutorialState();
          const completedSteps = { ...(cur.completedSteps || {}), [`s_${sheetsMode}_${step}`]: chkDone.checked };
          saveTutorialState({ completedSteps });
          renderTutorial();
        };
      }

      const btnPrev = $('#btnStepPrev');
      if (btnPrev) {
        btnPrev.onclick = () => {
          if (step > 1) {
            step--;
            saveTutorialState({ sheetsStep: step });
            renderTutorial();
          }
        };
      }

      const btnNext = $('#btnStepNext');
      if (btnNext) {
        btnNext.onclick = () => {
          if (step < 4) {
            step++;
            saveTutorialState({ sheetsStep: step });
            renderTutorial();
          } else {
            closeModal();
            render();
          }
        };
      }
    }

    renderTutorial();
  }

  // ==================== QUICK WIDGET MODE ====================
  function getWidgetShortcutUrl(kind) {
    const base = (location.protocol === 'http:' || location.protocol === 'https:')
      ? `${location.origin}${location.pathname}`
      : 'https://strukku.strukku-id.workers.dev/index.html';
    if (kind === 'scan') return `${base}?action=scan`;
    return `${base}?action=catat&type=${kind === 'pemasukan' ? 'pemasukan' : 'pengeluaran'}`;
  }

  function renderQuickWidgetView() {
    if (widgetMode.savedTx) {
      const tx = widgetMode.savedTx;
      return `
        <div class="widget-shell-card" style="text-align:center;">
          <div style="width:54px;height:54px;border-radius:18px;background:var(--primary-soft);color:var(--primary);display:flex;align-items:center;justify-content:center;margin:0 auto 12px;">
            ${iconSvg('check', 26)}
          </div>
          <div style="font-size:18px;font-weight:800;margin-bottom:4px;">Tersimpan!</div>
          <div style="font-size:13px;color:var(--text-muted);margin-bottom:16px;">
            ${tx.type === 'income' ? 'Pemasukan' : 'Pengeluaran'} <b>${formatIDR(tx.amount)}</b> (${esc(tx.merchant)}) berhasil dicatat${state?.settings?.sheetsAutoSync && state?.settings?.sheetsWebhookUrl ? ' &amp; dikirim ke Google Sheets' : ''}.
          </div>
          <div class="btn-row">
            <button id="btnWidgetAgain" type="button" class="btn btn-primary">Catat Lagi</button>
            <button id="btnWidgetFullApp" type="button" class="btn btn-secondary">Buka Aplikasi Penuh</button>
          </div>
        </div>
      `;
    }

    const type = widgetMode.type === 'income' ? 'income' : 'expense';
    const cats = type === 'income' ? INCOME_CATEGORIES : EXPENSE_CATEGORIES;
    if (!widgetMode.catId || !cats.some((c) => c.id === widgetMode.catId)) {
      widgetMode.catId = cats[0].id;
    }

    return `
      <div class="widget-shell-card">
        <div class="section-head" style="margin-bottom:12px;">
          <span class="section-title">Mode Catat Cepat</span>
          <button id="btnWidgetFullApp" type="button" class="link-btn">Buka Aplikasi Penuh →</button>
        </div>

        <div class="seg-tabs" style="grid-template-columns:1fr 1fr;margin-bottom:14px;">
          <button type="button" class="seg-tab ${type === 'expense' ? 'active' : ''}" data-widget-type="expense">Pengeluaran</button>
          <button type="button" class="seg-tab ${type === 'income' ? 'active' : ''}" data-widget-type="income">Pemasukan</button>
        </div>

        <form id="formWidgetQuick">
          <div class="form-group">
            <label class="form-label">Nominal</label>
            <div class="amount-input-wrap">
              <span class="amount-prefix">Rp</span>
              <input id="wgAmount" type="text" inputmode="numeric" class="amount-big-input" placeholder="0" required autofocus />
            </div>
            <div class="quick-amounts">
              ${[25000, 50000, 100000, 500000].map((v) => `
                <button type="button" class="quick-amt-pill" data-wg-add="${v}">+${v / 1000} rb</button>`).join('')}
            </div>
          </div>

          <div class="form-group">
            <label class="form-label">Kategori</label>
            <div class="cat-grid">
              ${cats.map((c) => `
                <button type="button" class="cat-option ${widgetMode.catId === c.id ? 'selected' : ''}" data-wg-cat="${c.id}">
                  <span style="color:${c.color}">${iconSvg(c.icon, 18)}</span>
                  <span>${esc(c.short)}</span>
                </button>`).join('')}
            </div>
          </div>

          <div class="two-col">
            <div class="form-group">
              <label class="form-label">Dompet</label>
              <select id="wgWallet" class="form-select">
                ${state.wallets.map((w) => `<option value="${esc(w.id)}">${esc(w.name)}</option>`).join('')}
              </select>
            </div>
            <div class="form-group">
              <label class="form-label">Catatan (Opsional)</label>
              <input id="wgNotes" type="text" class="form-input" placeholder="${type === 'income' ? 'Misal: Bonus' : 'Misal: Makan siang'}" />
            </div>
          </div>

          <button type="submit" class="btn btn-primary">Simpan ${type === 'income' ? 'Pemasukan' : 'Pengeluaran'}</button>
        </form>
      </div>
    `;
  }

  function bindQuickWidgetEvents() {
    const btnFull = $('#btnWidgetFullApp');
    if (btnFull) {
      btnFull.onclick = () => {
        widgetMode = { active: false, type: 'expense', savedTx: null };
        if (history.replaceState) {
          history.replaceState(null, '', location.pathname);
        }
        render();
      };
    }

    const btnAgain = $('#btnWidgetAgain');
    if (btnAgain) {
      btnAgain.onclick = () => {
        widgetMode.savedTx = null;
        render();
      };
    }

    $$('[data-widget-type]').forEach((b) => {
      b.onclick = () => {
        widgetMode.type = b.dataset.widgetType;
        widgetMode.catId = null;
        render();
      };
    });

    $$('[data-wg-cat]').forEach((b) => {
      b.onclick = () => {
        widgetMode.catId = b.dataset.wgCat;
        $$('[data-wg-cat]').forEach((x) => x.classList.toggle('selected', x.dataset.wgCat === widgetMode.catId));
      };
    });

    const amtInput = $('#wgAmount');
    if (amtInput) {
      amtInput.addEventListener('input', () => {
        const n = parseIDR(amtInput.value);
        amtInput.value = n ? n.toLocaleString('id-ID') : '';
      });
      $$('[data-wg-add]').forEach((b) => {
        b.onclick = () => {
          const cur = parseIDR(amtInput.value);
          amtInput.value = (cur + Number(b.dataset.wgAdd)).toLocaleString('id-ID');
        };
      });
    }

    const form = $('#formWidgetQuick');
    if (form) {
      form.onsubmit = async (e) => {
        e.preventDefault();
        const amount = parseIDR($('#wgAmount').value);
        if (amount <= 0) {
          showToast('Masukkan nominal yang valid.');
          return;
        }
        const type = widgetMode.type === 'income' ? 'income' : 'expense';
        const cat = getCategory(widgetMode.catId, type);
        const notes = $('#wgNotes').value.trim();
        const newTx = {
          id: DB.uid('tx'),
          type,
          amount,
          category: cat.id,
          walletId: $('#wgWallet').value,
          merchant: notes || cat.name,
          date: todayISO(),
          time: new Date().toTimeString().slice(0, 5),
          notes,
          items: [],
          source: 'manual',
          hasReceipt: false
        };
        state.transactions.unshift(newTx);
        selectedMonth = newTx.date.slice(0, 7);
        widgetMode.savedTx = newTx;
        await persistAndRender({ action: 'create', tx: newTx });
      };
    }
  }

  // ==================== INSTALL, SHARE & ONBOARDING MODALS ====================
  async function triggerInstallPwa() {
    if (isStandaloneMode()) {
      showToast('StrukKu sudah terpasang di perangkat ini!');
      return;
    }
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      const choice = await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      if (choice?.outcome === 'accepted') {
        showToast('StrukKu sedang dipasang ke layar utama...');
      }
      render();
      return;
    }
    openInstallGuideModal();
  }

  function openInstallGuideModal() {
    const ios = isIOSDevice();
    openModal(`
      <div class="sheet-header">
        <div class="sheet-title">Pasang StrukKu di Layar Utama</div>
        <button class="close-btn" id="btnCloseModal">&times;</button>
      </div>
      <p style="font-size:13px;color:var(--text-muted);margin:0 0 8px;">
        StrukKu bisa dipasang langsung seperti aplikasi biasa tanpa lewat Play Store / App Store, sangat ringan, dan bisa dipakai offline.
      </p>

      ${ios ? `
        <div class="form-label" style="margin-top:10px;">Panduan iPhone / iPad (Safari):</div>
        <div class="install-steps">
          <div class="install-step">
            <span class="install-step-num">1</span>
            <div>Pastikan link ini dibuka di browser <b>Safari</b>.</div>
          </div>
          <div class="install-step">
            <span class="install-step-num">2</span>
            <div>Ketuk tombol <b>Share</b> (ikon kotak dengan panah ke atas <b>↑</b>) di bagian bawah layar.</div>
          </div>
          <div class="install-step">
            <span class="install-step-num">3</span>
            <div>Geser ke bawah, lalu pilih <b>Add to Home Screen (Tambah ke Layar Utama)</b> → ketuk <b>Add</b>.</div>
          </div>
        </div>
      ` : `
        <div class="form-label" style="margin-top:10px;">Panduan Android (Chrome / Edge):</div>
        <div class="install-steps">
          <div class="install-step">
            <span class="install-step-num">1</span>
            <div>Buka halaman ini menggunakan browser <b>Google Chrome</b>.</div>
          </div>
          <div class="install-step">
            <span class="install-step-num">2</span>
            <div>Ketuk ikon menu titik tiga <b>⋮</b> di pojok kanan atas.</div>
          </div>
          <div class="install-step">
            <span class="install-step-num">3</span>
            <div>Pilih <b>Install app</b> atau <b>Tambahkan ke Layar Utama</b>, lalu konfirmasi <b>Install</b>.</div>
          </div>
        </div>
      `}

      ${deferredInstallPrompt ? `<button id="btnGuideInstallNow" class="btn btn-primary" style="margin-bottom:8px;">Install Sekarang (1-Ketukan)</button>` : ''}
      <button id="btnGuideDone" class="btn btn-secondary">Mengerti</button>
    `);

    $('#btnCloseModal').onclick = closeModal;
    $('#btnGuideDone').onclick = closeModal;
    const btnNow = $('#btnGuideInstallNow');
    if (btnNow) {
      btnNow.onclick = async () => {
        closeModal();
        await triggerInstallPwa();
      };
    }
  }

  function getShareUrl() {
    if (location.protocol === 'http:' || location.protocol === 'https:') {
      const basePath = location.pathname.replace(/[^/]*$/, '');
      return `${location.origin}${basePath}download.html`;
    }
    return location.href;
  }

  async function handleShareApp() {
    const shareUrl = getShareUrl();
    const shareText = global.STRUKKU_CONFIG?.defaultShareText || 'Cobain StrukKu — aplikasi keuangan & scan struk AI!';
    if (navigator.share && (location.protocol === 'https:' || location.hostname === 'localhost')) {
      try {
        await navigator.share({
          title: 'StrukKu — Rekap Keuangan & Scan Struk AI',
          text: shareText,
          url: shareUrl
        });
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return;
      }
    }
    openShareModal();
  }

  function openShareModal() {
    const shareUrl = getShareUrl();
    const shareText = global.STRUKKU_CONFIG?.defaultShareText || 'Cobain StrukKu — aplikasi keuangan & scan struk AI!';
    const isLocalFile = location.protocol === 'file:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1';
    const waUrl = `https://wa.me/?text=${encodeURIComponent(`${shareText}\n\n${shareUrl}`)}`;

    openModal(`
      <div class="sheet-header">
        <div class="sheet-title">Bagikan StrukKu</div>
        <button class="close-btn" id="btnCloseModal">&times;</button>
      </div>
      <p style="font-size:13px;color:var(--text-muted);margin:0;">
        Kirim link StrukKu ke teman atau keluarga agar mereka bisa langsung pakai dan install di HP masing-masing.
      </p>

      ${isLocalFile ? `
        <div class="info-banner" style="margin-top:10px;">
          <div>
            <strong>Sedang berjalan lokal</strong>
            <span>Upload folder <b>strukku</b> ke Cloudflare Pages / Netlify dulu supaya link bisa dibuka dari HP orang lain.</span>
          </div>
        </div>` : ''}

      <div class="share-url-box">
        <span class="share-url-text">${esc(shareUrl)}</span>
        <button id="btnCopyShareUrl" class="btn btn-primary btn-sm">Salin</button>
      </div>

      <div class="btn-row" style="margin-bottom:10px;">
        <a href="${esc(waUrl)}" target="_blank" rel="noopener" class="btn btn-primary" style="text-decoration:none;">Kirim WhatsApp</a>
        <button id="btnShareInstallGuide" class="btn btn-secondary">Cara Install HP</button>
      </div>
    `);

    $('#btnCloseModal').onclick = closeModal;
    $('#btnCopyShareUrl').onclick = async () => {
      try {
        await navigator.clipboard.writeText(shareUrl);
        showToast('Link StrukKu berhasil disalin!');
      } catch {
        showToast('Salin link secara manual dari kotak di atas.');
      }
    };
    $('#btnShareInstallGuide').onclick = () => openInstallGuideModal();
  }

  function openOnboardingModal() {
    openModal(`
      <div class="onboarding-hero">
        <img src="./icons/icon-192.png" alt="StrukKu" class="onboarding-logo" />
        <div class="onboarding-title">Selamat Datang di StrukKu!</div>
        <div class="onboarding-sub">
          Catat keuangan harian &amp; rekap pengeluaran otomatis hanya dengan memfoto struk belanja.
        </div>
      </div>

      <div class="onboarding-features">
        <div class="onboarding-feature">
          <span class="onboarding-feature-icon">${iconSvg('camera', 18)}</span>
          <div>
            <strong>Scan Struk Otomatis AI</strong>
            <span>Foto struk dari kamera atau galeri — nama toko, item, diskon &amp; total langsung terbaca.</span>
          </div>
        </div>
        <div class="onboarding-feature">
          <span class="onboarding-feature-icon">${iconSvg('wallet', 18)}</span>
          <div>
            <strong>Multi-Dompet, Anggaran &amp; Grafik</strong>
            <span>Pantau saldo Tunai, Bank, E-Wallet, batas anggaran bulanan, hingga target tabungan.</span>
          </div>
        </div>
        <div class="onboarding-feature">
          <span class="onboarding-feature-icon">${iconSvg('shield', 18)}</span>
          <div>
            <strong>100% Privasi Lokal di Perangkat</strong>
            <span>Semua catatan keuangan &amp; foto struk tersimpan aman di HP kamu sendiri.</span>
          </div>
        </div>
      </div>

      <button id="btnOnboardFresh" class="btn btn-primary" style="margin-bottom:8px;">Mulai Catatan Baru (Kosong)</button>
      <button id="btnOnboardDemo" class="btn btn-secondary">Lihat-lihat Dulu (Data Contoh)</button>
    `);

    $('#btnOnboardFresh').onclick = async () => {
      await DB.clearAllImages();
      const keepSettings = { ...state.settings, onboardingDone: true };
      state = DB.createEmptyState(keepSettings);
      closeModal();
      await persistAndRender();
      showToast('Siap! Mulai catat keuangan atau foto struk pertamamu.');
    };

    $('#btnOnboardDemo').onclick = async () => {
      state.settings.onboardingDone = true;
      closeModal();
      await persistAndRender();
      showToast('Mode data contoh aktif. Kamu bisa reset kapan saja.');
    };
  }

  // ==================== EVENT BINDING ====================
  function bindViewEvents() {
    // Shared click handlers
    $$('[data-tx-id]').forEach((el) => {
      el.onclick = () => openTxDetailModal(el.dataset.txId);
    });
    $$('[data-nav]').forEach((el) => {
      el.onclick = () => {
        activeTab = el.dataset.nav;
        render();
      };
    });
    $$('[data-pay-bill]').forEach((el) => {
      el.onclick = () => payRecurringBill(el.dataset.payBill);
    });

    // Home view
    const btnHomeInstall = $('#btnHomeInstall');
    if (btnHomeInstall) {
      btnHomeInstall.onclick = triggerInstallPwa;
    }
    const btnDismissInstall = $('#btnDismissInstall');
    if (btnDismissInstall) {
      btnDismissInstall.onclick = () => {
        installBannerDismissed = true;
        try {
          localStorage.setItem('strukku_install_dismissed', '1');
        } catch {}
        render();
      };
    }
    const btnPrivacy = $('#btnTogglePrivacy');
    if (btnPrivacy) {
      btnPrivacy.onclick = async () => {
        state.settings.hideBalances = !state.settings.hideBalances;
        await persistAndRender();
      };
    }
    const btnClearDemo = $('#btnClearDemo');
    if (btnClearDemo) {
      btnClearDemo.onclick = async () => {
        if (!confirm('Hapus data contoh dan mulai dengan catatan bersih?')) return;
        await DB.clearAllImages();
        state = DB.createEmptyState(state.settings);
        await persistAndRender();
        showToast('Siap! Data bersih telah disiapkan.');
      };
    }
    const btnGoApi = $('#btnGoApiSetting');
    if (btnGoApi) {
      btnGoApi.onclick = () => {
        activeTab = 'settings';
        render();
      };
    }
    const btnSeeBudgets = $('#btnSeeBudgets');
    if (btnSeeBudgets) {
      btnSeeBudgets.onclick = () => {
        activeTab = 'analytics';
        activeAnalyticsSubTab = 'budget';
        render();
      };
    }
    $$('[data-action]').forEach((btn) => {
      btn.onclick = () => {
        const act = btn.dataset.action;
        if (act === 'scan') openScanModal();
        else openTxFormModal(act);
      };
    });

    // History view
    $$('[data-history-mode]').forEach((btn) => {
      btn.onclick = () => {
        historyViewMode = btn.dataset.historyMode;
        render();
      };
    });
    $$('[data-cal-date]').forEach((btn) => {
      btn.onclick = () => {
        selectedCalendarDate = btn.dataset.calDate;
        render();
      };
    });
    const btnCalPrev = $('#btnCalPrevMonth');
    if (btnCalPrev) {
      btnCalPrev.onclick = () => {
        selectedMonth = shiftMonth(selectedMonth, -1);
        render();
      };
    }
    const btnCalNext = $('#btnCalNextMonth');
    if (btnCalNext) {
      btnCalNext.onclick = () => {
        selectedMonth = shiftMonth(selectedMonth, 1);
        render();
      };
    }
    const btnAddOnCalDate = $('#btnAddOnCalDate');
    if (btnAddOnCalDate) {
      btnAddOnCalDate.onclick = () => openTxFormModal('expense', null, selectedCalendarDate);
    }

    const searchEl = $('#historySearch');
    if (searchEl) {
      searchEl.oninput = () => {
        historyFilter.q = searchEl.value;
        const pos = searchEl.selectionStart;
        render();
        const nextInput = $('#historySearch');
        if (nextInput) {
          nextInput.focus();
          nextInput.setSelectionRange(pos, pos);
        }
      };
    }
    $$('[data-filter-type]').forEach((btn) => {
      btn.onclick = () => {
        historyFilter.type = btn.dataset.filterType;
        render();
      };
    });
    const wFilter = $('#historyWalletFilter');
    if (wFilter) {
      wFilter.onchange = () => {
        historyFilter.walletId = wFilter.value;
        render();
      };
    }
    const btnLiveExcel = $('#btnLiveExcel');
    if (btnLiveExcel) btnLiveExcel.onclick = openLiveExcelModal;
    const btnCsv = $('#btnExportCsv');
    if (btnCsv) btnCsv.onclick = exportCsv;

    // Analytics view
    $$('[data-subtab]').forEach((btn) => {
      btn.onclick = () => {
        activeAnalyticsSubTab = btn.dataset.subtab;
        render();
      };
    });
    const btnAddBudget = $('#btnAddBudget');
    if (btnAddBudget) btnAddBudget.onclick = openBudgetModal;
    $$('[data-del-budget]').forEach((btn) => {
      btn.onclick = async () => {
        state.budgets = state.budgets.filter((b) => b.id !== btn.dataset.delBudget);
        await persistAndRender();
        showToast('Anggaran dihapus.');
      };
    });
    const btnAddGoal = $('#btnAddGoal');
    if (btnAddGoal) btnAddGoal.onclick = openGoalModal;
    $$('[data-deposit-goal]').forEach((btn) => {
      btn.onclick = () => openDepositGoalModal(btn.dataset.depositGoal);
    });
    $$('[data-del-goal]').forEach((btn) => {
      btn.onclick = async () => {
        if (!confirm('Hapus target tabungan ini?')) return;
        state.goals = state.goals.filter((g) => g.id !== btn.dataset.delGoal);
        await persistAndRender();
      };
    });

    // Settings view — simplified AI status check (no API key setup needed for users)
    const btnTestApi = $('#btnTestApi');
    if (btnTestApi) {
      btnTestApi.onclick = async () => {
        const statusEl = $('#apiTestStatus');
        statusEl.style.color = 'var(--text-muted)';
        statusEl.textContent = 'Memeriksa status Server AI StrukKu...';
        const res = await Gemini.testProxyConnection({ proxyUrl: state.settings.proxyUrl, model: 'auto' });
        statusEl.style.color = res.ok ? 'var(--income)' : 'var(--expense)';
        statusEl.textContent = res.ok
          ? '✓ Server AI StrukKu aktif & siap membaca struk!'
          : (res.message || 'Server AI sedang sibuk, coba lagi sebentar.');
        if (res.ok) {
          proxyStatus = await Gemini.checkProxyStatus(state.settings.proxyUrl);
        }
      };
    }
    const btnAddWallet = $('#btnAddWallet');
    if (btnAddWallet) btnAddWallet.onclick = () => openWalletModal(null);
    $$('[data-edit-wallet]').forEach((btn) => {
      btn.onclick = () => {
        const w = state.wallets.find((x) => x.id === btn.dataset.editWallet);
        if (w) openWalletModal(w);
      };
    });
    $$('[data-del-wallet]').forEach((btn) => {
      btn.onclick = async () => {
        if (!confirm('Hapus dompet ini?')) return;
        state.wallets = state.wallets.filter((w) => w.id !== btn.dataset.delWallet);
        await persistAndRender({ action: 'sync_wallets' });
        showToast('Dompet dihapus.');
      };
    });

    $$('[data-copy-widget]').forEach((btn) => {
      btn.onclick = async () => {
        const link = getWidgetShortcutUrl(btn.dataset.copyWidget);
        try {
          await navigator.clipboard.writeText(link);
          showToast('Link pintasan cepat berhasil disalin!');
        } catch {
          showToast(link);
        }
      };
    });
    $$('[data-open-widget]').forEach((btn) => {
      btn.onclick = () => {
        const kind = btn.dataset.openWidget;
        if (kind === 'scan') {
          openScanModal();
        } else {
          widgetMode = { active: true, type: kind === 'pemasukan' ? 'income' : 'expense', savedTx: null };
          render();
        }
      };
    });
    const btnAddRec = $('#btnAddRecurring');
    if (btnAddRec) btnAddRec.onclick = openRecurringModal;
    $$('[data-del-recurring]').forEach((btn) => {
      btn.onclick = async () => {
        state.recurring = state.recurring.filter((r) => r.id !== btn.dataset.delRecurring);
        await persistAndRender();
      };
    });
    const swDark = $('#switchDark');
    if (swDark) {
      swDark.onclick = async () => {
        state.settings.darkMode = !state.settings.darkMode;
        applyTheme();
        await persistAndRender();
      };
    }
    const swPrivacy = $('#switchPrivacy');
    if (swPrivacy) {
      swPrivacy.onclick = async () => {
        state.settings.hideBalances = !state.settings.hideBalances;
        await persistAndRender();
      };
    }
    const btnOpenTutorialMenu = $('#btnOpenTutorialMenu');
    if (btnOpenTutorialMenu) btnOpenTutorialMenu.onclick = () => openTutorialModal('live');

    const btnOpenSheetsTutorial = $('#btnOpenSheetsTutorial');
    if (btnOpenSheetsTutorial) {
      btnOpenSheetsTutorial.onclick = () => {
        saveTutorialState({ seenSheets: true });
        openTutorialModal('sheets');
      };
    }

    const swSheets = $('#switchSheetsSync');
    if (swSheets) {
      swSheets.onclick = async () => {
        state.settings.sheetsAutoSync = !state.settings.sheetsAutoSync;
        await persistAndRender();
      };
    }
    const btnToggleChangeUrl = $('#btnToggleChangeSheetsUrl');
    if (btnToggleChangeUrl) {
      btnToggleChangeUrl.onclick = () => {
        const wrap = $('#sheetsUrlEditWrap');
        if (wrap) wrap.classList.toggle('hidden');
      };
    }
    const btnDisconnectSheets = $('#btnDisconnectSheets');
    if (btnDisconnectSheets) {
      btnDisconnectSheets.onclick = async () => {
        if (!confirm('Putuskan koneksi Google Sheets? Data lokal di StrukKu maupun isi spreadsheet tidak akan terhapus.')) return;
        state.settings.sheetsWebhookUrl = '';
        state.settings.sheetsSpreadsheetUrl = '';
        state.settings.sheetsSpreadsheetName = '';
        state.settings.sheetsLastSyncAt = '';
        state.settings.sheetsPendingQueue = [];
        await persistAndRender();
        showToast('Koneksi Google Sheets diputus.');
      };
    }
    const btnSyncAll1 = $('#btnSyncAllSheets');
    if (btnSyncAll1) btnSyncAll1.onclick = () => syncAllToGoogleSheets(true);
    const btnSyncAll2 = $('#btnSyncAllSheets2');
    if (btnSyncAll2) btnSyncAll2.onclick = () => syncAllToGoogleSheets(true);

    const btnSaveSheets = $('#btnSaveSheets');
    if (btnSaveSheets) {
      btnSaveSheets.onclick = async () => {
        const rawUrl = ($('#inputSheetsUrl')?.value || '').trim();
        const fbEl = $('#sheetsSyncFeedback');
        const check = validateSheetsWebAppUrl(rawUrl);
        if (!check.ok) {
          if (fbEl) {
            fbEl.style.color = 'var(--expense)';
            fbEl.textContent = check.message;
          }
          showToast(check.message);
          return;
        }
        if (fbEl) {
          fbEl.style.color = 'var(--text-muted)';
          fbEl.textContent = 'Menghubungkan & menyinkronkan data ke Google Sheets...';
        }
        state.settings.sheetsWebhookUrl = check.url;
        state.settings.sheetsAutoSync = true;
        saveTutorialState({ seenSheets: true });
        await DB.saveState(state);
        const ok = await syncAllToGoogleSheets(true);
        if (!ok && fbEl) {
          fbEl.style.color = 'var(--expense)';
          fbEl.textContent = 'URL tersimpan, namun sinkronisasi gagal. Pastikan akses Web App diatur ke "Anyone" dan internet aktif.';
        }
      };
    }
    const btnCopyScript = $('#btnCopyAppsScript');
    if (btnCopyScript) {
      btnCopyScript.onclick = async () => {
        try {
          await navigator.clipboard.writeText(APPS_SCRIPT_CODE);
          showToast('Kode Apps Script berhasil disalin!');
        } catch {
          showToast('Gagal menyalin otomatis. Coba izinkan akses clipboard.');
        }
      };
    }

    const btnInstall = $('#btnInstallPwa');
    if (btnInstall) {
      btnInstall.onclick = triggerInstallPwa;
    }
    const btnShareSettings = $('#btnShareSettings');
    if (btnShareSettings) {
      btnShareSettings.onclick = handleShareApp;
    }
    const btnBackup = $('#btnBackupJson');
    if (btnBackup) {
      btnBackup.onclick = () => {
        const safeCopy = JSON.parse(JSON.stringify(state));
        safeCopy.settings.geminiApiKey = ''; // Do not export secret API key in backup file
        safeCopy.settings.proxyAccessCode = ''; // Do not export server access code in backup file
        downloadFile(`StrukKu-Backup-${todayISO()}.json`, JSON.stringify(safeCopy, null, 2), 'application/json');
        showToast('Backup JSON berhasil diunduh!');
      };
    }
    const btnRestore = $('#btnRestoreJson');
    if (btnRestore) btnRestore.onclick = () => $('#inputRestoreJson').click();

    const btnLoadDemo = $('#btnLoadDemo');
    if (btnLoadDemo) {
      btnLoadDemo.onclick = async () => {
        if (!confirm('Muat ulang data contoh? Data saat ini akan diganti.')) return;
        const keepSettings = { ...state.settings };
        state = DB.createDemoState();
        state.settings = keepSettings;
        await persistAndRender();
        showToast('Data contoh dimuat.');
      };
    }
    const btnResetAll = $('#btnResetAll');
    if (btnResetAll) {
      btnResetAll.onclick = async () => {
        if (!confirm('Hapus semua transaksi & mulai dari nol?')) return;
        await DB.clearAllImages();
        state = DB.createEmptyState(state.settings);
        await persistAndRender();
        showToast('Semua data telah direset.');
      };
    }
  }

  // ==================== BOOTSTRAP ====================
  async function bootstrap() {
    state = await DB.init();
    if (state.settings.geminiModel === 'gemini-2.5-pro' || state.settings.geminiModel === 'gemini-2.0-flash') {
      state.settings.geminiModel = 'auto';
      await DB.saveState(state);
    }
    applyTheme();
    render();

    // Global static controls
    $('#btnPrevMonth').onclick = () => {
      selectedMonth = shiftMonth(selectedMonth, -1);
      render();
    };
    $('#btnNextMonth').onclick = () => {
      selectedMonth = shiftMonth(selectedMonth, 1);
      render();
    };
    $('#btnShareApp').onclick = handleShareApp;
    $('#btnThemeToggle').onclick = async () => {
      state.settings.darkMode = !state.settings.darkMode;
      applyTheme();
      await persistAndRender();
    };
    $$('.nav-item').forEach((btn) => {
      btn.onclick = () => {
        activeTab = btn.dataset.tab;
        render();
        window.scrollTo({ top: 0, behavior: 'smooth' });
      };
    });
    $('#btnOpenScanFab').onclick = openScanModal;

    $('#modalBackdrop').addEventListener('click', (e) => {
      if (e.target.id === 'modalBackdrop') closeModal();
    });

    // File pickers
    $('#inputCameraFile').addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (file) handlePickedReceiptFile(file);
    });
    $('#inputGalleryFile').addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (file) handlePickedReceiptFile(file);
    });
    $('#inputRestoreJson').addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        if (!Array.isArray(parsed.transactions) || !Array.isArray(parsed.wallets)) {
          throw new Error('Format file backup tidak valid.');
        }
        const keepKey = state.settings.geminiApiKey;
        state = parsed;
        if (!state.settings) state.settings = {};
        if (!state.settings.geminiApiKey && keepKey) state.settings.geminiApiKey = keepKey;
        applyTheme();
        await persistAndRender();
        showToast('Data berhasil dipulihkan!');
      } catch (err) {
        showToast(err.message || 'Gagal membaca file backup.');
      }
    });

    // PWA shortcuts & Quick Widget Mode URL handling (?action=catat&type=... | ?action=scan | #scan | #income)
    const urlParams = new URLSearchParams(window.location.search);
    const urlAction = urlParams.get('action');
    const urlType = urlParams.get('type');
    if (urlAction === 'catat') {
      widgetMode = {
        active: true,
        type: urlType === 'pemasukan' || urlType === 'income' ? 'income' : 'expense',
        savedTx: null
      };
      render();
    } else if (urlAction === 'scan' || window.location.hash === '#scan') {
      openScanModal();
    } else if (window.location.hash === '#income') {
      openTxFormModal('income');
    } else if (!state.settings.onboardingDone) {
      openOnboardingModal();
    }

    // Auto-detect serverless AI proxy (Cloudflare Pages / Netlify / Worker)
    Gemini.checkProxyStatus(state.settings.proxyUrl).then((status) => {
      proxyStatus = status;
      if (status.available) render();
    });

    // PWA Install Prompt
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredInstallPrompt = e;
      render();
    });

    window.addEventListener('appinstalled', () => {
      deferredInstallPrompt = null;
      showToast('StrukKu berhasil terpasang di layar utama!');
      render();
    });

    // Flush pending Google Sheets offline queue on reconnect & startup
    window.addEventListener('online', () => {
      flushPendingSheetsQueue(true);
    });
    if (state.settings.sheetsWebhookUrl && Array.isArray(state.settings.sheetsPendingQueue) && state.settings.sheetsPendingQueue.length > 0) {
      flushPendingSheetsQueue(false);
    }

    // Register Service Worker (when served over HTTP/HTTPS)
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  }

  document.addEventListener('DOMContentLoaded', bootstrap);
})(window);

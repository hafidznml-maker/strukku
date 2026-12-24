/**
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
}

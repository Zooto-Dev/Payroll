/**
 * Nexus daily backup — Google Apps Script
 * ----------------------------------------
 * Copies every important Nexus table into your Google Drive once a day:
 *   My Drive / Nexus Backups / <YYYY-MM-DD> / <table>.csv   (kept for KEEP_DAYS days)
 *   My Drive / Nexus Backups / Nexus Backup Log             (Google Sheet, one row per run)
 * Install Google Drive for Desktop to have the same folder mirrored on your laptop.
 *
 * One-time setup (Apps Script editor):
 *   1. Paste this file into the project (File > New script, or into the existing project).
 *   2. Project Settings > Script properties > add:
 *        SUPABASE_URL      = https://<project>.supabase.co   (same as the config sheet)
 *        SUPABASE_ANON_KEY = <anon key>                       (same as the config sheet)
 *        BACKUP_TOKEN      = <token from Nexus > Settings > Daily Backup > Generate backup token>
 *   3. Run installDailyTrigger() once (authorise when asked). It schedules nexusDailyBackup() every night at 02:00 IST.
 *   4. Run nexusDailyBackup() once by hand to check the first backup appears in Drive.
 * No Supabase service key is needed: the token only allows reading the backup tables.
 */
var KEEP_DAYS = 30;
var ROOT_FOLDER = 'Nexus Backups';
var PAGE = 5000;

function nexusDailyBackup() {
  var started = Date.now();
  var P = PropertiesService.getScriptProperties();
  var url = P.getProperty('SUPABASE_URL'), key = P.getProperty('SUPABASE_ANON_KEY'), token = P.getProperty('BACKUP_TOKEN');
  if (!url || !key || !token) throw new Error('Set SUPABASE_URL, SUPABASE_ANON_KEY and BACKUP_TOKEN in Script properties');
  var tz = 'Asia/Kolkata';
  var day = Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
  var root = folderIn_(DriveApp.getRootFolder(), ROOT_FOLDER);
  var dayFolder = folderIn_(root, day);
  var old = dayFolder.getFiles(); while (old.hasNext()) old.next().setTrashed(true);   // re-run on the same day replaces files

  var tables = rpc_(url, key, 'nx_backup_tables', {});
  var summary = [], errors = [], totalRows = 0;
  tables.forEach(function (t) {
    try {
      var rows = [], offset = 0, total = 0;
      while (true) {
        var page = rpc_(url, key, 'nx_backup_dump', { p_token: token, p_table: t, p_offset: offset, p_limit: PAGE });
        total = page.total || 0;
        rows = rows.concat(page.rows || []);
        offset += PAGE;
        if (!page.rows || page.rows.length < PAGE || offset >= total) break;
      }
      dayFolder.createFile(t + '.csv', toCsv_(rows), 'text/csv');
      summary.push(t + ':' + rows.length); totalRows += rows.length;
    } catch (e) { errors.push(t + ': ' + (e.message || e)); }
  });

  // keep only the last KEEP_DAYS daily folders
  var it = root.getFolders(), cutoff = Utilities.formatDate(new Date(Date.now() - KEEP_DAYS * 86400000), tz, 'yyyy-MM-dd');
  while (it.hasNext()) { var f = it.next(); if (/^\d{4}-\d{2}-\d{2}$/.test(f.getName()) && f.getName() < cutoff) f.setTrashed(true); }

  var secs = Math.round((Date.now() - started) / 1000);
  var status = errors.length ? (summary.length ? 'PARTIAL' : 'FAILED') : 'OK';
  logSheet_(root).appendRow([new Date(), day, status, tables.length - errors.length, totalRows, secs, errors.join(' | '), summary.join(', ')]);
  try { rpc_(url, key, 'nx_backup_log', { p_token: token, p_status: status, p_details: { day: day, tables: tables.length - errors.length, rows: totalRows, seconds: secs, errors: errors, where: 'Google Drive / ' + ROOT_FOLDER + ' / ' + day } }); } catch (e) {}
  if (errors.length) throw new Error('Backup ' + status + ': ' + errors.join(' | '));
}

function installDailyTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'nexusDailyBackup') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('nexusDailyBackup').timeBased().everyDays(1).atHour(2).inTimezone('Asia/Kolkata').create();
}

function rpc_(url, key, name, params) {
  var res = UrlFetchApp.fetch(url.replace(/\/+$/, '') + '/rest/v1/rpc/' + name, {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { apikey: key, Authorization: 'Bearer ' + key }, payload: JSON.stringify(params || {})
  });
  var code = res.getResponseCode(), body = res.getContentText();
  if (code < 200 || code >= 300) throw new Error(name + ' HTTP ' + code + ': ' + body.slice(0, 300));
  return JSON.parse(body);
}
function folderIn_(parent, name) { var it = parent.getFoldersByName(name); return it.hasNext() ? it.next() : parent.createFolder(name); }
function logSheet_(root) {
  var it = root.getFilesByName('Nexus Backup Log'), ss;
  if (it.hasNext()) ss = SpreadsheetApp.open(it.next());
  else { ss = SpreadsheetApp.create('Nexus Backup Log'); DriveApp.getFileById(ss.getId()).moveTo(root);
         ss.getActiveSheet().appendRow(['Run time', 'Backup day', 'Status', 'Tables', 'Rows', 'Seconds', 'Errors', 'Row counts']); }
  return ss.getActiveSheet();
}
function toCsv_(rows) {
  if (!rows.length) return '';
  var cols = {}; rows.forEach(function (r) { Object.keys(r).forEach(function (k) { cols[k] = true; }); });
  var head = Object.keys(cols);
  var q = function (v) { if (v === null || v === undefined) return ''; if (typeof v === 'object') v = JSON.stringify(v); v = String(v); return /[",\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
  var out = [head.map(q).join(',')];
  rows.forEach(function (r) { out.push(head.map(function (k) { return q(r[k]); }).join(',')); });
  return '﻿' + out.join('\r\n');
}

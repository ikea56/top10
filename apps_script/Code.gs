/**
 * 保有銘柄の保存用サーバー（Google スプレッドシート ＋ Apps Script）
 *
 * ・保有銘柄は、このスプレッドシートの「holdings」シートに保存されます（Googleのサーバー上）。
 *   端末・ブラウザ・キャッシュに依存しないので、スマホ変更や故障でも消えません。
 * ・操作には「合言葉」が必要です。合言葉はスクリプトプロパティ PASSPHRASE に保存します（コードには書きません）。
 * ・GitHubのトークンはフロントエンド（Webページ）には一切置きません。
 *   （任意）保有銘柄を変更した直後にサイトを再生成したい場合だけ、スクリプトプロパティに
 *   GITHUB_TOKEN（Actions の書き込み権限だけの細かい権限のトークン）と GITHUB_REPO（例: ikea56/top10）を入れます。
 *
 * 【版5で追加】
 *  ① 不祥事ページの「今すぐ更新」ボタン（action: refresh）… 合言葉なし。許可するworkflowは negative.yml だけ。10分に1回までに制限。
 *  ② 時刻トリガー（tick）… GitHubの予約実行は遅れたり飛ばされたりするため、決まった時刻にここから直接起動します。
 *     setupTriggers を1回だけ実行すると、5分ごとに tick が動きます（プロジェクトの設定でタイムゾーンを東京にしてください）。
 *  どちらも、スクリプトプロパティの GITHUB_TOKEN と GITHUB_REPO（例: ikea56/top10）を使います（Actions の読み書き権限だけの細かい権限のトークン）。
 *
 */
var VERSION = 5;                         // Code.gs の版（ブラウザで /exec を開いたときに表示。更新できているかの確認用）
var SHEET_NAME = 'holdings';
var MAX_HOLDINGS = 50;
var CODE_RE = /^[0-9]{3}[0-9A-Z]$/;      // 4桁の証券コード（新コード 285A 形式を含む）
var MAX_FAILS = 10;                      // 合言葉の連続失敗がこの回数に達したら15分ロック
var LOCK_SECONDS = 900;

function out_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function safeEqual_(a, b) {              // 長さと全文字を必ず比較する（途中で打ち切らない）
  var diff = a.length ^ b.length;
  for (var i = 0; i < Math.max(a.length, b.length); i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function sheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(SHEET_NAME);
  if (!sh) {
    sh = ss.insertSheet(SHEET_NAME);
    sh.appendRow(['code', 'added_at']);
  }
  return sh;
}

function readCodes_(sh) {
  var last = sh.getLastRow();
  if (last < 2) return [];
  return sh.getRange(2, 1, last - 1, 1).getValues()
    .map(function (r) { return String(r[0]).trim().toUpperCase(); })
    .filter(function (c) { return CODE_RE.test(c); });
}

function triggerRebuild_() {              // 任意機能：サイトの再生成を依頼（トークンはここ＝サーバー側にだけ保存）
  var p = PropertiesService.getScriptProperties();
  var token = p.getProperty('GITHUB_TOKEN'), repo = p.getProperty('GITHUB_REPO');
  if (!token || !repo) return false;
  var cache = CacheService.getScriptCache();
  if (cache.get('rebuild')) return true;  // 連続操作では1分に1回だけ依頼
  try {
    var res = UrlFetchApp.fetch('https://api.github.com/repos/' + repo + '/actions/workflows/daily.yml/dispatches', {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json' },
      payload: JSON.stringify({ ref: p.getProperty('GITHUB_BRANCH') || 'main' }),
      muteHttpExceptions: true
    });
    var ok = res.getResponseCode() === 204;
    if (ok) cache.put('rebuild', '1', 60);
    return ok;
  } catch (e) {
    return false;
  }
}

var REFRESH_TARGETS = { negative: 'negative.yml' };   // ボタンから起動してよいworkflow（これ以外は受け付けない）
var REFRESH_COOLDOWN = 600;                          // 同じworkflowは10分に1回まで（連打・いたずら対策）

function dispatch_(workflow) {
  var p = PropertiesService.getScriptProperties();
  var token = p.getProperty('GITHUB_TOKEN'), repo = p.getProperty('GITHUB_REPO');
  if (!token || !repo) return 'not_configured_github';
  try {
    var res = UrlFetchApp.fetch('https://api.github.com/repos/' + repo + '/actions/workflows/' + workflow + '/dispatches', {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
      payload: JSON.stringify({ ref: p.getProperty('GITHUB_BRANCH') || 'main' })
    });
    Logger.log(workflow + ' → ' + res.getResponseCode() + ' ' + res.getContentText());
    return res.getResponseCode() === 204 ? 'ok' : 'dispatch_failed_' + res.getResponseCode();
  } catch (e) {
    return 'dispatch_failed';
  }
}

function refresh_(target) {                          // ページの「今すぐ更新」ボタン用（合言葉なし）
  var wf = REFRESH_TARGETS[target];
  if (!wf) return { ok: false, error: 'bad_target' };
  var cache = CacheService.getScriptCache();
  if (cache.get('refresh_' + target)) return { ok: false, error: 'rate_limited' };
  var r = dispatch_(wf);
  if (r !== 'ok') return { ok: false, error: r };
  cache.put('refresh_' + target, '1', REFRESH_COOLDOWN);
  return { ok: true };
}

// ---- 時刻トリガー：決まった時刻にworkflowを直接起動（日本時間 HHmm）。その日1回だけ。 ----
var JOBS = [
  { name: 'negative', workflow: 'negative.yml', start: 600,  end: 730,  weekdaysOnly: false },  // 不祥事ページ：毎朝6:00〜（8:00までに完了）
  { name: 'daily',    workflow: 'daily.yml',    start: 640,  end: 800,  weekdaysOnly: true  },  // 株ランキング：平日6:40〜
  { name: 'fx',       workflow: 'fx.yml',       start: 700,  end: 830,  weekdaysOnly: false },  // ドル円
  { name: 'entry10',  workflow: 'entry10.yml',  start: 1010, end: 1040, weekdaysOnly: true  }   // 10時判定：10:10〜（10:27までに完了）
];

function tick() {
  var now = new Date();
  var dow = Number(Utilities.formatDate(now, 'Asia/Tokyo', 'u'));        // 1=月 … 7=日
  var hhmm = Number(Utilities.formatDate(now, 'Asia/Tokyo', 'HHmm'));
  var today = Utilities.formatDate(now, 'Asia/Tokyo', 'yyyy-MM-dd');
  var props = PropertiesService.getScriptProperties();
  JOBS.forEach(function (j) {
    if ((j.weekdaysOnly && dow >= 6) || hhmm < j.start || hhmm > j.end) return;
    if (props.getProperty('LAST_' + j.name) === today) return;
    if (dispatch_(j.workflow) === 'ok') props.setProperty('LAST_' + j.name, today);
  });
}

function setupTriggers() {                           // 1回だけ実行
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'tick') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('tick').timeBased().everyMinutes(5).create();
  Logger.log('5分ごとのトリガーを作りました');
}
function testNegative() { Logger.log(dispatch_('negative.yml')); }    // 動作確認：実行後、GitHubのActionsに negative-watch が出れば成功

function doGet() {                        // ブラウザで直接開いたとき（動作確認用。保有銘柄などのデータは返さない）
  var p = PropertiesService.getScriptProperties();
  return out_({ ok: true, service: 'holdings', version: VERSION,
                note: 'POSTで利用します' });
}

function doPost(e) {
  var req;
  try {
    req = JSON.parse(e.postData.contents);
  } catch (err) {
    return out_({ ok: false, error: 'bad_request' });
  }
  if (req && req.action === 'refresh') return out_(refresh_(String(req.target || '')));   // 合言葉なし（許可先と回数を制限）
  var props = PropertiesService.getScriptProperties();
  var secret = props.getProperty('PASSPHRASE');
  if (!secret || secret.length < 8) return out_({ ok: false, error: 'not_configured' });

  var cache = CacheService.getScriptCache();
  var fails = Number(cache.get('fails') || 0);
  if (fails >= MAX_FAILS) return out_({ ok: false, error: 'locked' });
  if (!safeEqual_(String(req.key || ''), secret)) {
    cache.put('fails', String(fails + 1), LOCK_SECONDS);
    return out_({ ok: false, error: 'unauthorized' });
  }
  cache.remove('fails');

  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var sh = sheet_();
    var codes = readCodes_(sh);
    var action = String(req.action || 'list');
    if (action === 'list') {
      return out_({ ok: true, holdings: codes });
    }
    var code = String(req.code || '').trim().toUpperCase();
    if (!CODE_RE.test(code)) return out_({ ok: false, error: 'bad_code' });

    if (action === 'add') {
      if (codes.indexOf(code) >= 0) return out_({ ok: true, holdings: codes, note: 'already' });
      if (codes.length >= MAX_HOLDINGS) return out_({ ok: false, error: 'too_many' });
      sh.appendRow([code, new Date()]);
      codes.push(code);
      return out_({ ok: true, holdings: codes, rebuild: triggerRebuild_() });
    }
    if (action === 'remove') {
      var last = sh.getLastRow();
      for (var row = last; row >= 2; row--) {
        if (String(sh.getRange(row, 1).getValue()).trim().toUpperCase() === code) sh.deleteRow(row);
      }
      codes = readCodes_(sh);
      return out_({ ok: true, holdings: codes, rebuild: triggerRebuild_() });
    }
    return out_({ ok: false, error: 'bad_action' });
  } finally {
    lock.releaseLock();
  }
}

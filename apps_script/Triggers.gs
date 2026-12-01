/**
 * GitHub Actions の「自動実行（スケジュール）」は1〜2時間遅れたり、飛ばされたりすることがあります。
 * この Google Apps Script は、決まった時刻にGitHubの workflow を直接起動して、それを防ぎます（5分ごとに時刻を見て、その日1回だけ起動）。
 *
 * 【設定（1回だけ。PCのブラウザがおすすめ）】
 *  1. https://script.google.com で「新しいプロジェクト」を作り、このファイルの中身を貼り付ける（保持用の Code.gs とは別のプロジェクト）
 *  2. 左の ⚙「プロジェクトの設定」→ タイムゾーンを (GMT+09:00) 東京 にする
 *  3. 同じ画面の「スクリプト プロパティ」に GITHUB_TOKEN を追加し、値に GitHub のトークンを入れる
 *       作り方：GitHub → 右上アイコン → Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token
 *         Repository access: Only select repositories → ikea56/top10
 *         Permissions → Repository permissions → Actions: Read and write（これだけ）
 *       ※ トークンは、この「スクリプト プロパティ」にだけ入れる（サイトのJavaScriptやリポジトリには入れない）
 *  4. エディタで setup を選んで「実行」→ 権限を許可（5分ごとに tick が動くトリガーが作られる）
 *  5. 動作確認：runNegative を実行 → GitHub の Actions に negative-watch が出れば成功
 */
var OWNER = 'ikea56';
var REPO = 'top10';
var REF = 'main';

// 起動するworkflowと時間帯（日本時間 HHmm）。weekdaysOnly: true なら月〜金だけ。
var JOBS = [
  { name: 'negative', workflow: 'negative.yml', start: 600,  end: 730,  weekdaysOnly: false },  // 不祥事ページ：毎朝6:00〜（8:00までに完了）
  { name: 'entry10',  workflow: 'entry10.yml',  start: 1010, end: 1040, weekdaysOnly: true  }   // 10時判定：10:10〜（10:27までに完了）
  // 株ランキングも確実に動かしたいときは、次の行の先頭の // を消す：
  // , { name: 'daily', workflow: 'daily.yml', start: 700, end: 800, weekdaysOnly: true }
];

function tick() {
  var now = new Date();
  var dow = Number(Utilities.formatDate(now, 'Asia/Tokyo', 'u'));        // 1=月 … 7=日
  var hhmm = Number(Utilities.formatDate(now, 'Asia/Tokyo', 'HHmm'));
  var today = Utilities.formatDate(now, 'Asia/Tokyo', 'yyyy-MM-dd');
  var props = PropertiesService.getScriptProperties();
  JOBS.forEach(function (j) {
    if ((j.weekdaysOnly && dow >= 6) || hhmm < j.start || hhmm > j.end) return;
    if (props.getProperty('LAST_' + j.name) === today) return;           // その日は起動済み
    if (dispatch_(j.workflow)) props.setProperty('LAST_' + j.name, today);
  });
}

function runNegative() { Logger.log(dispatch_('negative.yml') ? '起動しました（GitHubのActionsを確認）' : '失敗しました（ログを確認）'); }
function runEntry10() { Logger.log(dispatch_('entry10.yml') ? '起動しました（GitHubのActionsを確認）' : '失敗しました（ログを確認）'); }

function dispatch_(workflow) {
  var token = PropertiesService.getScriptProperties().getProperty('GITHUB_TOKEN');
  if (!token) { Logger.log('GITHUB_TOKEN が未設定です'); return false; }
  var url = 'https://api.github.com/repos/' + OWNER + '/' + REPO + '/actions/workflows/' + workflow + '/dispatches';
  var res = UrlFetchApp.fetch(url, {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    payload: JSON.stringify({ ref: REF })
  });
  Logger.log(workflow + ' → GitHub応答: ' + res.getResponseCode() + ' ' + res.getContentText());
  return res.getResponseCode() === 204;
}

function setup() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'tick') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('tick').timeBased().everyMinutes(5).create();
  Logger.log('5分ごとのトリガーを作りました');
}

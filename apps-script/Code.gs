/* =========================================================
   地球人的奇妙日常 — 投稿後端（Google Apps Script）
   貼到 Google 試算表的「擴充功能 → Apps Script」裡使用，
   設定步驟請看 README.md。

   GET                     → 回傳「公開」有打勾的投稿（最新 50 則，JSON，含中英翻譯）
   GET  ?action=reactions  → 回傳每張卡片的「喜歡」「雞蛋」數
   POST                    → 新增一則投稿（投稿者自己設定編輯密碼）
   POST {action:"edit"}    → 用編輯密碼修改投稿
   POST {action:"hide"}    → 用編輯密碼刪除（隱藏）投稿
   POST {action:"react"}   → 更新某張卡片的「喜歡」「雞蛋」數
   ========================================================= */

const SHEET_NAME = '投稿';
const REACTION_SHEET = '反應';
const REACTION_HEADERS = ['卡片 ID', '喜歡', '雞蛋'];
const HEADERS = ['時間', '暱稱', '國家', '洲別', '分類', '圖示', '標題', '內容', '公開', '編輯密碼',
                 '英文標題', '英文內容', '中文標題', '中文內容'];
const TR_COL = 11;      // 翻譯從第 11 欄（K）開始，共 4 欄；由程式自動填，清空就會重新翻譯
const PUBLIC_COL = 9;    // 「公開」在第 9 欄（I）
const PASS_COL = 10;     // 「編輯密碼」在第 10 欄（J）：平常存加密後的值。
                         // 想幫某則投稿設定或重設密碼：直接在 J 欄打上新密碼（明碼），
                         // 第一次用它編輯成功時，就會自動換成加密後的值。
const CONTINENTS = ['亞洲', '歐洲', '美洲', '非洲', '大洋洲'];
const CATEGORIES = ['festival', 'daily', 'trivia'];

// 新投稿是否直接公開：true = 送出後馬上出現在圖鑑；false = 要你在試算表勾選「公開」才會出現
const AUTO_PUBLISH = true;

/* ---------- 第一次使用：在編輯器上方選 setup 按「執行」 ---------- */
function setup() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_NAME) || ss.insertSheet(SHEET_NAME);
  sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight('bold');
  sheet.setFrozenRows(1);

  const rs = ss.getSheetByName(REACTION_SHEET) || ss.insertSheet(REACTION_SHEET);
  rs.getRange(1, 1, 1, REACTION_HEADERS.length).setValues([REACTION_HEADERS]).setFontWeight('bold');
  rs.setFrozenRows(1);
}

/* ---------- 讀取 ---------- */
function doGet(e) {
  if (e && e.parameter && e.parameter.action === 'reactions') return json(readReactions());

  const sheet = getSheet();
  const last = sheet.getLastRow();
  if (last < 2) return json([]);

  const rows = sheet.getRange(2, 1, last - 1, TR_COL + 3).getValues();
  const items = [];
  for (let i = rows.length - 1; i >= 0 && items.length < 50; i--) {
    const r = rows[i];
    if (r[PUBLIC_COL - 1] !== true || r[1] === '') continue;
    const item = rowToItem(r);
    let tr = r.slice(TR_COL - 1, TR_COL + 3).map(String);
    // 還沒翻譯過（或編輯後被清空）：現在翻，存回試算表，下次就不用再翻
    if (tr.some(v => v === '')) {
      tr = translatePost(item.title, item.content);
      if (tr) sheet.getRange(i + 2, TR_COL, 1, 4).setValues([tr.map(safe)]);
    }
    if (tr) item.tr = { en: { title: tr[0], content: tr[1] }, zh: { title: tr[2], content: tr[3] } };
    items.push(item);
  }
  return json(items);
}

// 中文投稿翻成英文、英文（或其他語言）投稿翻成繁體中文；失敗就回傳 null，下次再試
function translatePost(title, content) {
  try {
    const isChinese = /[\u4e00-\u9fff]/.test(title + content);
    if (isChinese) {
      return [LanguageApp.translate(title, '', 'en'), LanguageApp.translate(content, '', 'en'), title, content];
    }
    return [title, content, LanguageApp.translate(title, '', 'zh-TW'), LanguageApp.translate(content, '', 'zh-TW')];
  } catch (err) {
    return null;
  }
}

function rowToItem(r) {
  return {
    id: 'S' + new Date(r[0]).getTime(),   // 用投稿時間當作固定 ID，刪掉其他列也不會跑掉
    created_at: Utilities.formatDate(new Date(r[0]), 'Asia/Taipei', 'yyyy-MM-dd HH:mm'),
    nickname: String(r[1]),
    country: String(r[2]),
    continent: String(r[3]),
    category: String(r[4]),
    emoji: String(r[5]),
    title: String(r[6]),
    content: String(r[7])
  };
}

/* ---------- 寫入：新增、編輯、刪除、按讚 ---------- */
function doPost(e) {
  let data;
  try {
    data = JSON.parse(e.postData.contents);
  } catch (err) {
    return json({ ok: false, error: '資料格式錯誤' });
  }

  if (data.action === 'react') return json(react(data));
  if (data.action === 'edit') return json(editPost(data));
  if (data.action === 'hide') return json(hidePost(data));
  return json(addPost(data));
}

// 檢查投稿內容；後端一定要檢查，因為網址是公開的，不能只靠網頁上的檢查
function validate(data) {
  const f = name => String(data[name] || '').trim();
  const item = {
    nickname: f('nickname'), country: f('country'), continent: f('continent'),
    category: f('category'), emoji: f('emoji'), title: f('title'), content: f('content')
  };
  const errors = [];
  const len = s => Array.from(s).length;
  if (len(item.nickname) < 1 || len(item.nickname) > 20) errors.push('暱稱需為 1～20 字');
  if (len(item.country) < 1 || len(item.country) > 30) errors.push('國家／地區需為 1～30 字');
  if (CONTINENTS.indexOf(item.continent) < 0) errors.push('洲別不正確');
  if (CATEGORIES.indexOf(item.category) < 0) errors.push('分類不正確');
  // 圖示：任何 emoji 都可以（最多 8 個字元、不能有一般文字），網站以後加新圖示就不用改這裡
  if (!/^\p{Extended_Pictographic}/u.test(item.emoji) || item.emoji.length > 8 || /[\p{L}\p{N}<>]/u.test(item.emoji)) errors.push('圖示不正確');
  if (len(item.title) < 2 || len(item.title) > 20) errors.push('標題需為 2～20 字');
  if (len(item.content) < 20 || len(item.content) > 200) errors.push('內容需為 20～200 字');
  if (data.agree !== 'yes') errors.push('請勾選同意公開分享');
  const pw = String(data.password || '');
  if (Array.from(pw).length < 4 || Array.from(pw).length > 20) errors.push('編輯密碼需為 4～20 字');
  return { item, errors };
}

function addPost(data) {
  const { item, errors } = validate(data);
  if (errors.length) return { ok: false, error: errors.join('、') };

  // 同時有很多人投稿時排隊寫入，避免資料互相蓋掉
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const now = new Date();
    const sheet = getSheet();
    sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight('bold');
    item.id = 'S' + now.getTime();
    sheet.appendRow([
      now, safe(item.nickname), safe(item.country), item.continent, item.category,
      item.emoji, safe(item.title), safe(item.content), AUTO_PUBLISH, passHash(data.password)
    ]);
    // 「公開」欄做成核取方塊：打勾才會顯示在網站上，取消勾選就隱藏
    sheet.getRange(sheet.getLastRow(), PUBLIC_COL).insertCheckboxes().setValue(AUTO_PUBLISH);
    item.created_at = Utilities.formatDate(now, 'Asia/Taipei', 'yyyy-MM-dd HH:mm');
  } finally {
    lock.releaseLock();
  }
  return { ok: true, published: AUTO_PUBLISH, item: item };
}

// 找到某則投稿在第幾列，並確認密碼正確
function findOwnRow(sheet, id, password) {
  const last = sheet.getLastRow();
  if (last < 2) return { error: '找不到這則投稿' };
  if (!password) return { error: '請輸入編輯密碼' };
  const rows = sheet.getRange(2, 1, last - 1, PASS_COL).getValues();
  for (let i = 0; i < rows.length; i++) {
    if ('S' + new Date(rows[i][0]).getTime() !== String(id)) continue;
    const raw = rows[i][PASS_COL - 1];
    const stored = String(raw === '' || raw == null ? '' : raw);
    const isHashed = /^[0-9a-f]{64}$/.test(stored);
    // 在試算表手動打 0123 這種密碼時，試算表會把它變成數字 123（吃掉開頭的 0），所以數字也要比對
    const plainOk = stored === password || (typeof raw === 'number' && /^\d+$/.test(password) && Number(password) === raw);
    const ok = stored !== '' && (isHashed ? hashMatches(stored, rows[i][0], password) : plainOk);
    if (!ok) return { error: stored ? '密碼不正確' : '這則投稿沒有設定編輯密碼，請到試算表 J 欄設定' };
    // 手動打的明碼、或舊格式的加密值，用對一次之後換成新的加密值
    if (stored !== passHash(password)) sheet.getRange(i + 2, PASS_COL).setValue(passHash(password));
    return { row: i + 2, values: rows[i] };
  }
  return { error: '找不到這則投稿' };
}

function editPost(data) {
  const { item, errors } = validate({ ...data, agree: 'yes', password: '0000' });   // 編輯時不檢查密碼長度，只比對密碼對不對
  if (errors.length) return { ok: false, error: errors.join('、') };
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const sheet = getSheet();
    const found = findOwnRow(sheet, data.id, String(data.password || ''));
    if (found.error) return { ok: false, error: found.error };
    // 只改第 2～8 欄（暱稱～內容），時間、公開、編輯碼不動
    sheet.getRange(found.row, 2, 1, 7).setValues([[
      safe(item.nickname), safe(item.country), item.continent, item.category,
      item.emoji, safe(item.title), safe(item.content)
    ]]);
    sheet.getRange(found.row, TR_COL, 1, 4).setValues([['', '', '', '']]);   // 內容改了，翻譯清空，下次讀取時重新翻
    const result = rowToItem([found.values[0], item.nickname, item.country, item.continent,
                              item.category, item.emoji, item.title, item.content]);
    return { ok: true, item: result };
  } finally {
    lock.releaseLock();
  }
}

// 刪除 = 取消勾選「公開」：網站上看不到，但資料還留在試算表，需要時可以找回來
function hidePost(data) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const sheet = getSheet();
    const found = findOwnRow(sheet, data.id, String(data.password || ''));
    if (found.error) return { ok: false, error: found.error };
    sheet.getRange(found.row, PUBLIC_COL).setValue(false);
    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}

// 密碼加密。注意：不能把投稿時間算進去，因為試算表存時間會去掉毫秒，讀回來就對不上了
function passHash(password) {
  return hash('curious-earth:pw:' + password);
}

// 比對加密後的密碼。舊版格式的密碼對不上時，到試算表 J 欄直接打上新密碼就能重設
function hashMatches(stored, time, password) {
  return stored === passHash(password);
}

// SHA-256
function hash(text) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(text), Utilities.Charset.UTF_8)
    .map(b => ('0' + (b & 0xff).toString(16)).slice(-2)).join('');
}

/* ---------- 喜歡／砸雞蛋 ---------- */
function getReactionSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let rs = ss.getSheetByName(REACTION_SHEET);
  if (!rs) {
    rs = ss.insertSheet(REACTION_SHEET);
    rs.getRange(1, 1, 1, REACTION_HEADERS.length).setValues([REACTION_HEADERS]).setFontWeight('bold');
  }
  return rs;
}

// 回傳 { "TW": { like: 3, egg: 1 }, "S1763...": { ... } }
function readReactions() {
  const rs = getReactionSheet();
  const last = rs.getLastRow();
  const map = {};
  if (last < 2) return map;
  rs.getRange(2, 1, last - 1, 3).getValues().forEach(r => {
    if (r[0] !== '') map[String(r[0])] = { like: Number(r[1]) || 0, egg: Number(r[2]) || 0 };
  });
  return map;
}

// data = { action: "react", id: "TW", like: 1 | 0 | -1, egg: 1 | 0 | -1 }
// 換按鈕時（喜歡 → 雞蛋）會一次送 like:-1、egg:1
function react(data) {
  const id = String(data.id || '');
  if (!/^([A-Z]{2}\d?|S\d{10,14})$/.test(id)) return { ok: false, error: '卡片 ID 不正確' };
  const step = v => Math.max(-1, Math.min(1, Math.round(Number(v) || 0)));
  const dLike = step(data.like), dEgg = step(data.egg);

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const rs = getReactionSheet();
    const last = rs.getLastRow();
    const ids = last >= 2 ? rs.getRange(2, 1, last - 1, 1).getValues().map(r => String(r[0])) : [];
    const index = ids.indexOf(id);
    if (index < 0) {
      const counts = { like: Math.max(0, dLike), egg: Math.max(0, dEgg) };
      rs.appendRow([id, counts.like, counts.egg]);
      return { ok: true, id: id, counts: counts };
    }
    const range = rs.getRange(index + 2, 2, 1, 2);
    const cur = range.getValues()[0];
    const counts = {
      like: Math.max(0, (Number(cur[0]) || 0) + dLike),
      egg: Math.max(0, (Number(cur[1]) || 0) + dEgg)
    };
    range.setValues([[counts.like, counts.egg]]);
    return { ok: true, id: id, counts: counts };
  } finally {
    lock.releaseLock();
  }
}

/* ---------- 小工具 ---------- */
function getSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  return ss.getSheetByName(SHEET_NAME) || ss.getSheets()[0];
}

// 以 = + - @ 開頭的文字，試算表會當成公式執行；前面加 ' 讓它保持純文字
function safe(text) {
  return /^[=+\-@]/.test(text) ? "'" + text : text;
}

function json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

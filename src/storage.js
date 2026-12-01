/**
 * ototori-kun — localStorage ユーティリティ（倫理審査対応）
 *
 * 保存キー:
 *   ototori_sessions     : セッションレコードの配列
 *   ototori_note_results : 音符評価レコードの配列
 *   ototori_admin_pw     : 管理者パスワード（平文）
 *
 * 収集しないデータ:
 *   - 児童の氏名・住所・学籍番号等
 *   - マイク音声の生データ（解析後即時破棄）
 *   - 位置情報・デバイス識別情報
 */

const KEYS = {
  SESSIONS:     'ototori_sessions',
  NOTE_RESULTS: 'ototori_note_results',
  ADMIN_PW:     'ototori_admin_pw',
};

// ── セッション ID 生成 ────────────────────────────────────────────────────
// 形式: sess_YYYYMMDDHHMMSS_NNN
export function generateSessionId() {
  const now = new Date();
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const rand = pad(Math.floor(Math.random() * 1000), 3);
  return `sess_${date}${time}_${rand}`;
}

// ── セッション操作 ────────────────────────────────────────────────────────

/** localStorage から全セッションを取得する */
export function getAllSessions() {
  try {
    return JSON.parse(localStorage.getItem(KEYS.SESSIONS) || '[]');
  } catch {
    return [];
  }
}

/**
 * セッションを保存する（同一 sessionId があれば上書き）
 * @param {{ sessionId, studentId, sessionDate, durationSeconds, songId, part, difficulty }} session
 */
export function saveSession(session) {
  const sessions = getAllSessions();
  const idx = sessions.findIndex(s => s.sessionId === session.sessionId);
  if (idx >= 0) {
    sessions[idx] = session;
  } else {
    sessions.push(session);
  }
  localStorage.setItem(KEYS.SESSIONS, JSON.stringify(sessions));
}

// ── 音符評価操作 ──────────────────────────────────────────────────────────

/** localStorage から全音符評価レコードを取得する */
export function getAllNoteResults() {
  try {
    return JSON.parse(localStorage.getItem(KEYS.NOTE_RESULTS) || '[]');
  } catch {
    return [];
  }
}

/**
 * 音符評価レコードを追加保存する
 * @param {{ sessionId, noteIndex, targetMidi, ratingLabel, avgDiffSemitones }} noteResult
 */
export function saveNoteResult(noteResult) {
  const results = getAllNoteResults();
  results.push(noteResult);
  localStorage.setItem(KEYS.NOTE_RESULTS, JSON.stringify(results));
}

// ── 削除操作 ──────────────────────────────────────────────────────────────

/**
 * 特定の識別番号に紐づくすべてのデータを削除する（同意撤回時）
 * @param {string} studentId 削除対象の識別番号
 * @returns {number} 削除されたセッション数
 */
export function deleteByStudentId(studentId) {
  const allSessions = getAllSessions();
  const targetSessionIds = new Set(
    allSessions.filter(s => s.studentId === studentId).map(s => s.sessionId)
  );

  const remainingSessions = allSessions.filter(s => s.studentId !== studentId);
  localStorage.setItem(KEYS.SESSIONS, JSON.stringify(remainingSessions));

  const remainingNoteResults = getAllNoteResults().filter(
    r => !targetSessionIds.has(r.sessionId)
  );
  localStorage.setItem(KEYS.NOTE_RESULTS, JSON.stringify(remainingNoteResults));

  return targetSessionIds.size;
}

/** すべてのデータを削除する（研究終了時） */
export function deleteAllData() {
  localStorage.removeItem(KEYS.SESSIONS);
  localStorage.removeItem(KEYS.NOTE_RESULTS);
}

// ── 管理者パスワード ──────────────────────────────────────────────────────

/** 管理者パスワードが設定済みかどうかを返す */
export function hasAdminPassword() {
  return !!localStorage.getItem(KEYS.ADMIN_PW);
}

/** 管理者パスワードを設定する */
export function setAdminPassword(pw) {
  localStorage.setItem(KEYS.ADMIN_PW, pw);
}

/** 管理者パスワードを検証する */
export function verifyAdminPassword(pw) {
  return localStorage.getItem(KEYS.ADMIN_PW) === pw;
}

// ── CSV エクスポート ──────────────────────────────────────────────────────

function escapeCsv(val) {
  if (val === null || val === undefined) return '';
  const str = String(val);
  if (str.includes(',') || str.includes('"') || str.includes('\n')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function toCsvString(rows, headers) {
  const lines = [headers.join(',')];
  for (const row of rows) {
    lines.push(headers.map(h => escapeCsv(row[h])).join(','));
  }
  return lines.join('\n');
}

/**
 * セッションデータを CSV 文字列として生成する
 * @param {string|null} filterStudentId  null の場合は全件
 */
export function exportSessionsCsv(filterStudentId = null) {
  let sessions = getAllSessions();
  if (filterStudentId) {
    sessions = sessions.filter(s => s.studentId === filterStudentId);
  }
  const headers = [
    'sessionId', 'studentId', 'sessionDate',
    'durationSeconds', 'songId', 'part', 'difficulty',
  ];
  return toCsvString(sessions, headers);
}

/**
 * 音符評価データを CSV 文字列として生成する
 * @param {string|null} filterStudentId  null の場合は全件
 */
export function exportNoteResultsCsv(filterStudentId = null) {
  let sessions = getAllSessions();
  if (filterStudentId) {
    sessions = sessions.filter(s => s.studentId === filterStudentId);
  }
  const targetSessionIds = new Set(sessions.map(s => s.sessionId));

  let noteResults = getAllNoteResults();
  if (filterStudentId) {
    noteResults = noteResults.filter(r => targetSessionIds.has(r.sessionId));
  }

  const headers = [
    'sessionId', 'noteIndex', 'targetMidi', 'ratingLabel', 'avgDiffSemitones',
  ];
  return toCsvString(noteResults, headers);
}

/**
 * CSV 文字列をブラウザのダウンロードとして保存する
 * @param {string} content   CSV 文字列
 * @param {string} filename  保存ファイル名
 */
export function downloadCsv(content, filename) {
  const bom = '\uFEFF'; // Excel での文字化け防止 BOM
  const blob = new Blob([bom + content], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

// ── 集計ユーティリティ ────────────────────────────────────────────────────

/** 登録されている識別番号の一覧を昇順で返す */
export function getStudentIds() {
  const sessions = getAllSessions();
  return [...new Set(sessions.map(s => s.studentId))].sort();
}

/** データ件数のサマリーを返す */
export function getDataSummary() {
  const sessions     = getAllSessions();
  const noteResults  = getAllNoteResults();
  const studentIds   = [...new Set(sessions.map(s => s.studentId))];
  return {
    sessionCount:    sessions.length,
    noteResultCount: noteResults.length,
    studentCount:    studentIds.length,
    studentIds,
  };
}

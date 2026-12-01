/**
 * AdminView — ototori-kun 管理者画面（倫理審査対応）
 *
 * 機能:
 *   1. パスワード認証（初回はパスワード設定）
 *   2. データサマリー表示
 *   3. CSV エクスポート（全件 / 識別番号指定）
 *   4. 識別番号別データ削除（同意撤回対応）
 *   5. 全データ一括削除（研究終了対応）
 */

import { useState, useEffect, useCallback } from 'react';
import {
  hasAdminPassword,
  setAdminPassword,
  verifyAdminPassword,
  getDataSummary,
  getAllSessions,
  exportSessionsCsv,
  exportNoteResultsCsv,
  downloadCsv,
  deleteByStudentId,
  deleteAllData,
} from './storage.js';

// ── スタイル定数 ──────────────────────────────────────────────────────────
const card = {
  background: '#fff',
  border: '1px solid #ddd',
  borderRadius: 8,
  padding: '16px 20px',
  marginBottom: 20,
};

const btn = (color = '#3c7ac8', disabled = false) => ({
  padding: '10px 20px',
  fontSize: 14,
  background: disabled ? '#ccc' : color,
  color: 'white',
  border: 'none',
  borderRadius: 6,
  cursor: disabled ? 'not-allowed' : 'pointer',
  fontWeight: 'bold',
  marginRight: 8,
  marginTop: 4,
  opacity: disabled ? 0.7 : 1,
});

const inputSt = {
  width: '100%',
  padding: '10px 12px',
  fontSize: 15,
  borderRadius: 6,
  border: '1px solid #bbb',
  boxSizing: 'border-box',
  marginTop: 4,
};

// ── パスワード設定画面 ────────────────────────────────────────────────────
function SetPasswordView({ onSet }) {
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [error, setError] = useState('');

  const handleSubmit = (e) => {
    e.preventDefault();
    if (pw.length < 4) {
      setError('パスワードは4文字以上で設定してください。');
      return;
    }
    if (pw !== pw2) {
      setError('パスワードが一致しません。');
      return;
    }
    setAdminPassword(pw);
    onSet();
  };

  return (
    <div style={{ maxWidth: 400, margin: '0 auto', padding: 24 }}>
      <h2 style={{ fontSize: 18, marginBottom: 16, color: '#333' }}>
        🔑 管理者パスワードの初期設定
      </h2>
      <p style={{ fontSize: 13, color: '#666', marginBottom: 20 }}>
        管理者画面にアクセスするためのパスワードを設定してください。
        パスワードはこの端末にのみ保存されます。
      </p>
      {error && (
        <p style={{ color: '#c00', background: '#fff0f0', padding: 10, borderRadius: 6, marginBottom: 12 }}>
          {error}
        </p>
      )}
      <form onSubmit={handleSubmit}>
        <div style={{ marginBottom: 14 }}>
          <label style={{ fontSize: 13, fontWeight: 'bold', color: '#444' }}>
            パスワード
          </label>
          <input
            type="password"
            value={pw}
            onChange={e => setPw(e.target.value)}
            style={inputSt}
            placeholder="4文字以上"
            autoComplete="new-password"
          />
        </div>
        <div style={{ marginBottom: 20 }}>
          <label style={{ fontSize: 13, fontWeight: 'bold', color: '#444' }}>
            パスワード（確認）
          </label>
          <input
            type="password"
            value={pw2}
            onChange={e => setPw2(e.target.value)}
            style={inputSt}
            placeholder="もう一度入力"
            autoComplete="new-password"
          />
        </div>
        <button type="submit" style={btn('#3c7ac8')}>
          設定する
        </button>
      </form>
    </div>
  );
}

// ── ログイン画面 ──────────────────────────────────────────────────────────
function LoginView({ onLogin }) {
  const [pw, setPw] = useState('');
  const [error, setError] = useState('');

  const handleSubmit = (e) => {
    e.preventDefault();
    if (verifyAdminPassword(pw)) {
      onLogin();
    } else {
      setError('パスワードが違います。');
      setPw('');
    }
  };

  return (
    <div style={{ maxWidth: 360, margin: '0 auto', padding: 24 }}>
      <h2 style={{ fontSize: 18, marginBottom: 16, color: '#333' }}>
        🔒 管理者ログイン
      </h2>
      {error && (
        <p style={{ color: '#c00', background: '#fff0f0', padding: 10, borderRadius: 6, marginBottom: 12 }}>
          {error}
        </p>
      )}
      <form onSubmit={handleSubmit}>
        <div style={{ marginBottom: 20 }}>
          <label style={{ fontSize: 13, fontWeight: 'bold', color: '#444' }}>
            パスワード
          </label>
          <input
            type="password"
            value={pw}
            onChange={e => setPw(e.target.value)}
            style={inputSt}
            autoFocus
            autoComplete="current-password"
          />
        </div>
        <button type="submit" style={btn('#3c7ac8')}>
          ログイン
        </button>
      </form>
    </div>
  );
}

// ── 確認ダイアログ ────────────────────────────────────────────────────────
function ConfirmDialog({ message, onConfirm, onCancel }) {
  return (
    <div style={{
      position: 'fixed', inset: 0,
      background: 'rgba(0,0,0,0.5)',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      zIndex: 1000,
    }}>
      <div style={{
        background: 'white',
        borderRadius: 10,
        padding: 28,
        maxWidth: 380,
        width: '90%',
        boxShadow: '0 8px 32px rgba(0,0,0,0.3)',
      }}>
        <p style={{ fontSize: 15, color: '#333', marginBottom: 24, lineHeight: 1.6 }}>
          {message}
        </p>
        <div style={{ display: 'flex', gap: 12, justifyContent: 'flex-end' }}>
          <button onClick={onCancel} style={btn('#888')}>キャンセル</button>
          <button onClick={onConfirm} style={btn('#c0392b')}>削除する</button>
        </div>
      </div>
    </div>
  );
}

// ── メイン管理者画面 ──────────────────────────────────────────────────────
function AdminPanel({ onClose }) {
  const [summary, setSummary]               = useState(null);
  const [sessions, setSessions]             = useState([]);
  const [filterStudentId, setFilterStudentId] = useState('');
  const [deleteTargetId, setDeleteTargetId] = useState('');
  const [confirmAll, setConfirmAll]         = useState(false);
  const [confirmId, setConfirmId]           = useState(false);
  const [message, setMessage]              = useState('');

  const refresh = useCallback(() => {
    setSummary(getDataSummary());
    setSessions(getAllSessions());
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  const showMsg = (text) => {
    setMessage(text);
    setTimeout(() => setMessage(''), 3000);
  };

  // CSV エクスポート
  const handleExportAll = () => {
    const now = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    downloadCsv(exportSessionsCsv(null), `ototori_sessions_${now}.csv`);
    downloadCsv(exportNoteResultsCsv(null), `ototori_notes_${now}.csv`);
    showMsg('CSVを2ファイルダウンロードしました（セッション・音符評価）');
  };

  const handleExportFiltered = () => {
    if (!filterStudentId.trim()) {
      showMsg('識別番号を入力してください。');
      return;
    }
    const id = filterStudentId.trim();
    const now = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    downloadCsv(exportSessionsCsv(id), `ototori_sessions_${id}_${now}.csv`);
    downloadCsv(exportNoteResultsCsv(id), `ototori_notes_${id}_${now}.csv`);
    showMsg(`識別番号 ${id} のCSVをダウンロードしました。`);
  };

  // 識別番号別削除
  const handleDeleteById = () => {
    const id = deleteTargetId.trim();
    if (!id) { showMsg('識別番号を入力してください。'); return; }
    setConfirmId(true);
  };

  const executeDeleteById = () => {
    const id = deleteTargetId.trim();
    const count = deleteByStudentId(id);
    setConfirmId(false);
    setDeleteTargetId('');
    refresh();
    showMsg(`識別番号 ${id} のデータ（${count} セッション）を削除しました。`);
  };

  // 全削除
  const executeDeleteAll = () => {
    deleteAllData();
    setConfirmAll(false);
    refresh();
    showMsg('全データを削除しました。');
  };

  if (!summary) return <p style={{ padding: 24, color: '#888' }}>読み込み中...</p>;

  return (
    <div style={{ padding: 24, maxWidth: 620, margin: '0 auto', fontFamily: 'sans-serif', fontSize: 15 }}>
      {/* ヘッダー */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 24 }}>
        <h2 style={{ fontSize: 18, color: '#222', margin: 0 }}>🗂️ 管理者画面</h2>
        <button onClick={onClose} style={{ ...btn('#888'), marginRight: 0, marginTop: 0 }}>
          ← 練習画面に戻る
        </button>
      </div>

      {/* メッセージ */}
      {message && (
        <div style={{
          background: '#e8f5e9', border: '1px solid #a5d6a7',
          borderRadius: 6, padding: '10px 16px', marginBottom: 16, color: '#2e7d32', fontSize: 13,
        }}>
          ✅ {message}
        </div>
      )}

      {/* データサマリー */}
      <div style={card}>
        <h3 style={{ fontSize: 15, fontWeight: 'bold', color: '#333', marginTop: 0, marginBottom: 12 }}>
          📊 現在のデータ件数
        </h3>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
          <tbody>
            <tr>
              <td style={{ padding: '6px 0', color: '#666' }}>セッション数</td>
              <td style={{ padding: '6px 0', fontWeight: 'bold', color: '#222' }}>{summary.sessionCount} 件</td>
            </tr>
            <tr>
              <td style={{ padding: '6px 0', color: '#666' }}>音符評価数</td>
              <td style={{ padding: '6px 0', fontWeight: 'bold', color: '#222' }}>{summary.noteResultCount} 件</td>
            </tr>
            <tr>
              <td style={{ padding: '6px 0', color: '#666' }}>識別番号数</td>
              <td style={{ padding: '6px 0', fontWeight: 'bold', color: '#222' }}>{summary.studentCount} 名</td>
            </tr>
            <tr>
              <td style={{ padding: '6px 0', color: '#666' }}>識別番号一覧</td>
              <td style={{ padding: '6px 0', color: '#555', fontSize: 13 }}>
                {summary.studentIds.length > 0
                  ? summary.studentIds.join('、')
                  : '（なし）'}
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      {/* CSV エクスポート（全件） */}
      <div style={card}>
        <h3 style={{ fontSize: 15, fontWeight: 'bold', color: '#333', marginTop: 0, marginBottom: 8 }}>
          📥 CSVエクスポート（全件）
        </h3>
        <p style={{ fontSize: 12, color: '#666', marginBottom: 12 }}>
          セッション一覧と音符評価の2ファイルをダウンロードします。
          識別番号のみ含み、氏名は含みません。
        </p>
        <button
          onClick={handleExportAll}
          disabled={summary.sessionCount === 0}
          style={btn('#2980b9', summary.sessionCount === 0)}
        >
          全データをダウンロード
        </button>
      </div>

      {/* CSV エクスポート（識別番号指定） */}
      <div style={card}>
        <h3 style={{ fontSize: 15, fontWeight: 'bold', color: '#333', marginTop: 0, marginBottom: 8 }}>
          📥 CSVエクスポート（識別番号指定）
        </h3>
        <p style={{ fontSize: 12, color: '#666', marginBottom: 12 }}>
          特定の児童のデータのみダウンロードします。
        </p>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <input
            type="text"
            value={filterStudentId}
            onChange={e => setFilterStudentId(e.target.value)}
            placeholder="例: S001"
            style={{ ...inputSt, width: 160, marginTop: 0 }}
          />
          <button
            onClick={handleExportFiltered}
            style={btn('#2980b9')}
          >
            ダウンロード
          </button>
        </div>
      </div>

      {/* セッション一覧 */}
      {sessions.length > 0 && (
        <div style={card}>
          <h3 style={{ fontSize: 15, fontWeight: 'bold', color: '#333', marginTop: 0, marginBottom: 12 }}>
            📋 セッション一覧（最新20件）
          </h3>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
              <thead>
                <tr style={{ background: '#f5f5f5' }}>
                  {['識別番号', '練習日時', '曲', 'パート', '難易度', '時間(秒)'].map(h => (
                    <th key={h} style={{ padding: '6px 8px', textAlign: 'left', borderBottom: '1px solid #ddd', color: '#555' }}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {[...sessions].reverse().slice(0, 20).map((s, i) => (
                  <tr key={s.sessionId} style={{ background: i % 2 === 0 ? 'white' : '#fafafa' }}>
                    <td style={{ padding: '5px 8px', borderBottom: '1px solid #eee', fontWeight: 'bold' }}>{s.studentId}</td>
                    <td style={{ padding: '5px 8px', borderBottom: '1px solid #eee', color: '#555' }}>
                      {s.sessionDate ? s.sessionDate.slice(0, 16).replace('T', ' ') : '—'}
                    </td>
                    <td style={{ padding: '5px 8px', borderBottom: '1px solid #eee' }}>{s.songId || '—'}</td>
                    <td style={{ padding: '5px 8px', borderBottom: '1px solid #eee' }}>{s.part || '—'}</td>
                    <td style={{ padding: '5px 8px', borderBottom: '1px solid #eee' }}>{s.difficulty || '—'}</td>
                    <td style={{ padding: '5px 8px', borderBottom: '1px solid #eee', textAlign: 'right' }}>
                      {s.durationSeconds ?? '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 識別番号別削除（同意撤回対応） */}
      <div style={{ ...card, borderColor: '#f5a623' }}>
        <h3 style={{ fontSize: 15, fontWeight: 'bold', color: '#b7610a', marginTop: 0, marginBottom: 8 }}>
          🗑️ 識別番号指定削除（同意撤回時）
        </h3>
        <p style={{ fontSize: 12, color: '#666', marginBottom: 12 }}>
          同意を撤回した児童の識別番号を入力し、その児童に紐づくすべてのデータを削除します。
        </p>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <input
            type="text"
            value={deleteTargetId}
            onChange={e => setDeleteTargetId(e.target.value)}
            placeholder="例: S001"
            style={{ ...inputSt, width: 160, marginTop: 0 }}
          />
          <button
            onClick={handleDeleteById}
            disabled={!deleteTargetId.trim()}
            style={btn('#e67e22', !deleteTargetId.trim())}
          >
            削除
          </button>
        </div>
      </div>

      {/* 全データ一括削除（研究終了時） */}
      <div style={{ ...card, borderColor: '#c0392b' }}>
        <h3 style={{ fontSize: 15, fontWeight: 'bold', color: '#c0392b', marginTop: 0, marginBottom: 8 }}>
          ⚠️ 全データ一括削除（研究終了後）
        </h3>
        <p style={{ fontSize: 12, color: '#666', marginBottom: 12 }}>
          この端末に保存されているすべての練習データを完全に削除します。
          操作は取り消せません。必ず事前にCSVエクスポートを行ってください。
        </p>
        <button
          onClick={() => setConfirmAll(true)}
          disabled={summary.sessionCount === 0}
          style={btn('#c0392b', summary.sessionCount === 0)}
        >
          全データを削除する
        </button>
      </div>

      {/* 確認ダイアログ: 識別番号削除 */}
      {confirmId && (
        <ConfirmDialog
          message={`識別番号「${deleteTargetId.trim()}」に紐づくすべてのデータを削除します。この操作は取り消せません。本当に削除しますか？`}
          onConfirm={executeDeleteById}
          onCancel={() => setConfirmId(false)}
        />
      )}

      {/* 確認ダイアログ: 全件削除 */}
      {confirmAll && (
        <ConfirmDialog
          message={`全データ（${summary.sessionCount} セッション、${summary.noteResultCount} 件の音符評価）を完全に削除します。この操作は取り消せません。本当に削除しますか？`}
          onConfirm={executeDeleteAll}
          onCancel={() => setConfirmAll(false)}
        />
      )}
    </div>
  );
}

// ── エクスポート（認証フロー込み） ────────────────────────────────────────
export default function AdminView({ onClose }) {
  const [phase, setPhase] = useState(
    () => hasAdminPassword() ? 'login' : 'setup'
  );

  if (phase === 'setup') {
    return <SetPasswordView onSet={() => setPhase('panel')} />;
  }
  if (phase === 'login') {
    return <LoginView onLogin={() => setPhase('panel')} />;
  }
  return <AdminPanel onClose={onClose} />;
}

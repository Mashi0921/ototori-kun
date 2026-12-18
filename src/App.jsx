/**
 * 音取りくん — マルチトラック完全同期再生 + マイクピッチ検出 + ノート単位評価
 *            + 倫理審査対応セッション管理（2026年11月改訂版）
 *
 * 同期設計の核心:
 *   - Tone.Transport を唯一の時間基準とする
 *   - 各 Player は .sync().start(0) のみ使用（個別 start/seek 禁止）
 *   - シーク = pause → Transport.seconds 変更 → start
 *
 * iPad Safari 注意点:
 *   - AudioContext は必ずユーザー操作のコールバック内で resume する (Tone.start())
 *   - <Audio> タグは使用しない（Web Audio API に統一）
 *   - range input には touch-action: none が必要な場合あり（CSS で設定済み）
 *   - requestAnimationFrame は setInterval より精度が安定
 *
 * 倫理審査対応:
 *   - 収集データ: 識別番号・セッション情報・音符評価（氏名・音声データは収集しない）
 *   - 保存先: localStorage（端末ローカル、外部送信なし）
 *   - 管理者画面: パスワード保護付き CSVエクスポート・個別削除・全件削除
 */

import { useEffect, useRef, useState, useCallback } from 'react';
import * as Tone from 'tone';
import AdminView from './AdminView.jsx';
import { generateSessionId, saveSession, saveNoteResult } from './storage.js';

// ── トラック定義 ──────────────────────────────────────────────────────────────
const TRACKS = [
  { id: 'soprano',       label: 'ソプラノ' },
  { id: 'alto',          label: 'アルト' },
  { id: 'accompaniment', label: '伴奏' },
];

const INITIAL_VOLUMES = Object.fromEntries(TRACKS.map(t => [t.id, 0]));

// ── 難易度定義 ────────────────────────────────────────────────────────────────
const DIFFICULTIES = [
  { id: 'easy',   label: '★', tolerance: 1.5 },
  { id: 'normal', label: '★★', tolerance: 1.0 },
  { id: 'hard',   label: '★★★', tolerance: 0.5 },
];

// ── 五線譜座標系定数 ──────────────────────────────────────────────────────────
const STAFF_CONFIG = {
  svgWidth: 160,
  svgHeight: 196,
  lineSpacing: 20,
  baseY: 100,
  yPixelPerStep: 10,
  staffLineY: [20, 40, 60, 80, 100],
  noteCircleRadius: 6,
  stemLength: 24,
  stemWidth: 2,
  stemStdDev: 12,
  referenceNote: { octave: 4, noteIndex: 2, position: 0 },  // E4
};

// ── 白鍵マッピングテーブル ────────────────────────────────────────────────────
const WHITE_KEY_MAP = {
  0: 0, 2: 1, 4: 2, 5: 3, 7: 4, 9: 5, 11: 6,
};

const IS_BLACK_KEY = (noteInOctave) => ![0, 2, 4, 5, 7, 9, 11].includes(noteInOctave);

// ── 異名同音マッピング ────────────────────────────────────────────────────────
const ENHARMONIC_MAP = {
  1:  { note1: { midi: 0,  name: 'ド',   accidental: '♯' }, note2: { midi: 2,  name: 'レ',   accidental: '♭' } },
  3:  { note1: { midi: 2,  name: 'レ',   accidental: '♯' }, note2: { midi: 4,  name: 'ミ',   accidental: '♭' } },
  6:  { note1: { midi: 5,  name: 'ファ', accidental: '♯' }, note2: { midi: 7,  name: 'ソ',   accidental: '♭' } },
  8:  { note1: { midi: 7,  name: 'ソ',   accidental: '♯' }, note2: { midi: 9,  name: 'ラ',   accidental: '♭' } },
  10: { note1: { midi: 9,  name: 'ラ',   accidental: '♯' }, note2: { midi: 11, name: 'シ',   accidental: '♭' } },
};

// ── 白鍵の音名テーブル ────────────────────────────────────────────────────────
const WHITE_KEY_NAMES = { 0: 'ド', 2: 'レ', 4: 'ミ', 5: 'ファ', 7: 'ソ', 9: 'ラ', 11: 'シ' };

// ── ユーティリティ ────────────────────────────────────────────────────────────
const formatTime = (sec) => {
  const s = Math.max(0, sec);
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
};

function calculateTrimmedMean(values) {
  if (values.length === 0) return 0;
  if (values.length < 10) return values.reduce((a, b) => a + b, 0) / values.length;
  const sorted = [...values].sort((a, b) => a - b);
  const trimCount = Math.floor(values.length * 0.1);
  const trimmed = sorted.slice(trimCount, values.length - trimCount);
  return trimmed.reduce((a, b) => a + b, 0) / trimmed.length;
}

function getMidiPosition(midi) {
  if (midi === null || midi === undefined) return null;
  const octave = Math.floor(midi / 12) - 1;
  const noteInOctave = midi % 12;
  const noteIndex = WHITE_KEY_MAP[noteInOctave];
  if (noteIndex === undefined) return null;
  const refConfig = STAFF_CONFIG.referenceNote;
  return (octave - refConfig.octave) * 7 + (noteIndex - refConfig.noteIndex);
}

function getMidiY(midi) {
  const position = getMidiPosition(midi);
  if (position === null) return null;
  return STAFF_CONFIG.baseY - position * STAFF_CONFIG.yPixelPerStep;
}

function isStemDown(midi) {
  const position = getMidiPosition(midi);
  if (position === null) return true;
  return position > 4;
}

function getStemX(cx, midi) {
  return isStemDown(midi) ? (cx - STAFF_CONFIG.stemStdDev) : (cx + STAFF_CONFIG.stemStdDev);
}

function getStemYRange(midi, noteY) {
  if (isStemDown(midi)) {
    return { y1: noteY, y2: noteY + STAFF_CONFIG.stemLength };
  }
  return { y1: noteY, y2: noteY - STAFF_CONFIG.stemLength };
}

function getEnharmonicPair(midi) {
  const noteInOctave = midi % 12;
  const mapping = ENHARMONIC_MAP[noteInOctave];
  if (!mapping) return null;
  return {
    note1: { ...mapping.note1, midi: midi - 1 },
    note2: { ...mapping.note2, midi: midi + 1 },
  };
}

// ── オートコリレーション ──────────────────────────────────────────────────────
function autoCorrelate(buffer, sampleRate) {
  const SIZE = buffer.length;
  let rms = 0;
  for (let i = 0; i < SIZE; i++) rms += buffer[i] * buffer[i];
  rms = Math.sqrt(rms / SIZE);
  if (rms < 0.01) return null;

  let r1 = 0, r2 = SIZE - 1;
  const thres = 0.2;
  for (let i = 0; i < SIZE / 2; i++) { if (Math.abs(buffer[i]) < thres) { r1 = i; break; } }
  for (let i = 1; i < SIZE / 2; i++) { if (Math.abs(buffer[SIZE - i]) < thres) { r2 = SIZE - i; break; } }

  const buf = buffer.slice(r1, r2);
  const len = buf.length;
  if (len < 2) return null;

  const c = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    for (let j = 0; j < len - i; j++) c[i] += buf[j] * buf[j + i];
  }

  let d = 0;
  while (d < len - 1 && c[d] > c[d + 1]) d++;

  let maxval = -Infinity, maxpos = -1;
  for (let i = d; i < len; i++) {
    if (c[i] > maxval) { maxval = c[i]; maxpos = i; }
  }
  if (maxpos < 1) return null;

  let T0 = maxpos;
  if (maxpos > 0 && maxpos < len - 1) {
    const x1 = c[maxpos - 1], x2 = c[maxpos], x3 = c[maxpos + 1];
    T0 = maxpos + 0.5 * (x1 - x3) / (x1 - 2 * x2 + x3);
  }
  return sampleRate / T0;
}

// ── MIDI / 周波数 変換 ────────────────────────────────────────────────────────
function midiToNote(midiNote) {
  if (midiNote === null || midiNote === undefined) return '--';
  const octave = Math.floor(midiNote / 12) - 1;
  const noteIndex = midiNote % 12;
  const noteNames = ['ド', 'ド♯/レ♭', 'レ', 'レ♯/ミ♭', 'ミ', 'ファ', 'ファ♯/ソ♭', 'ソ', 'ソ♯/ラ♭', 'ラ', 'ラ♯/シ♭', 'シ'];
  return `${noteNames[noteIndex]}${octave}`;
}

function midiToFreq(midiNote) {
  if (midiNote === null || midiNote === undefined) return null;
  return 440 * Math.pow(2, (midiNote - 69) / 12);
}

function getCentDiff(micFreq, targetFreq) {
  if (!micFreq || !targetFreq) return null;
  return 1200 * Math.log2(micFreq / targetFreq);
}

function getTargetMidi(notes, currentTime) {
  if (!notes) return null;
  const note = notes.find(n => currentTime >= n.start && currentTime < n.end);
  return note ? note.midi : null;
}

function getPitchRating(micFreq, targetMidi, tolerance) {
  if (!micFreq || targetMidi === null) return null;
  const targetFreq = 440 * Math.pow(2, (targetMidi - 69) / 12);
  const diffSemitones = 12 * Math.log2(micFreq / targetFreq);
  if (diffSemitones > tolerance + 1.0) return { label: '高い',     color: '#e05050' };
  if (diffSemitones > tolerance)       return { label: '少し高い', color: '#e09050' };
  if (diffSemitones > -tolerance)      return { label: 'いいね！', color: '#3ca83c' };
  if (diffSemitones > -tolerance - 1.0) return { label: '少し低い', color: '#5090e0' };
                                         return { label: '低い',     color: '#a050e0' };
}

function getRatingFromDiffSemitones(diffSemitones, tolerance) {
  if (diffSemitones === null || diffSemitones === undefined) return null;
  if (diffSemitones > tolerance + 1.0) return { label: '高い',     color: '#e05050' };
  if (diffSemitones > tolerance)       return { label: '少し高い', color: '#e09050' };
  if (diffSemitones > -tolerance)      return { label: 'いいね！', color: '#3ca83c' };
  if (diffSemitones > -tolerance - 1.0) return { label: '少し低い', color: '#5090e0' };
                                         return { label: '低い',     color: '#a050e0' };
}

// ── NoteCard SVG コンポーネント ───────────────────────────────────────────────
function NoteCard({ midi, rating }) {
  const { svgWidth, svgHeight, staffLineY, noteCircleRadius, stemWidth } = STAFF_CONFIG;
  const noteColor = rating?.color || '#999';

  if (midi === null) {
    return (
      <svg width={200} height={245} viewBox={`0 0 ${svgWidth} ${svgHeight}`} style={{ background: 'white', border: '2px solid #ddd', borderRadius: 12, boxShadow: '0 2px 8px rgba(0,0,0,0.1)', display: 'block', margin: '0 auto' }}>
        <rect width={svgWidth} height={svgHeight} fill="white" />
        <text x={svgWidth / 2} y={svgHeight / 2} textAnchor="middle" dy="0.3em" fontSize={20} fontWeight="bold" fill="#999">休符</text>
      </svg>
    );
  }

  const noteInOctave = midi % 12;
  const isBlackKey = IS_BLACK_KEY(noteInOctave);

  if (isBlackKey) {
    const enharmonic = getEnharmonicPair(midi);
    if (!enharmonic) return <svg width={svgWidth} height={svgHeight} style={{ background: 'white', border: '2px solid #ddd', borderRadius: 8 }}><rect width={svgWidth} height={svgHeight} fill="white" /></svg>;

    const y1 = getMidiY(enharmonic.note1.midi);
    const stemX1 = getStemX(55, enharmonic.note1.midi);
    const stem1 = getStemYRange(enharmonic.note1.midi, y1 || 0);
    const y2 = getMidiY(enharmonic.note2.midi);
    const stemX2 = getStemX(105, enharmonic.note2.midi);
    const stem2 = getStemYRange(enharmonic.note2.midi, y2 || 0);

    return (
      <svg width={200} height={245} viewBox={`0 0 ${svgWidth} ${svgHeight}`} style={{ background: 'white', border: '2px solid #ddd', borderRadius: 12, boxShadow: '0 2px 8px rgba(0,0,0,0.1)', display: 'block', margin: '0 auto' }}>
        <rect width={svgWidth} height={svgHeight} fill="white" />
        {staffLineY.map((lineY, i) => <line key={i} x1={15} y1={lineY} x2={145} y2={lineY} stroke="#e0e0e0" strokeWidth="1" />)}
        {y1 !== null && <g><circle cx={55} cy={y1} r={noteCircleRadius} fill={noteColor} /><line x1={stemX1} y1={stem1.y1} x2={stemX1} y2={stem1.y2} stroke={noteColor} strokeWidth={stemWidth} /></g>}
        {y2 !== null && <g><circle cx={105} cy={y2} r={noteCircleRadius} fill={noteColor} /><line x1={stemX2} y1={stem2.y1} x2={stemX2} y2={stem2.y2} stroke={noteColor} strokeWidth={stemWidth} /></g>}
        <text x={39} y={135} fontSize={11} fontWeight="bold" fill="#999" textAnchor="end">{enharmonic.note1.accidental}</text>
        <text x={55} y={145} fontSize={15} fontWeight="bold" fill="#333" textAnchor="middle">{enharmonic.note1.name}</text>
        <text x={89} y={135} fontSize={11} fontWeight="bold" fill="#999" textAnchor="end">{enharmonic.note2.accidental}</text>
        <text x={105} y={145} fontSize={15} fontWeight="bold" fill="#333" textAnchor="middle">{enharmonic.note2.name}</text>
        {rating && <g><rect x={12} y={152} width={136} height={38} rx={10} fill={noteColor} opacity={0.16} /><text x={svgWidth / 2} y={179} textAnchor="middle" fontSize={21} fontWeight="bold" fill={noteColor} stroke="#fff" strokeWidth={3} paintOrder="stroke">{rating.label}</text></g>}
      </svg>
    );
  }

  const y = getMidiY(midi);
  if (y === null) return <svg width={svgWidth} height={svgHeight} style={{ background: 'white', border: '2px solid #ddd', borderRadius: 8 }}><rect width={svgWidth} height={svgHeight} fill="white" /></svg>;

  const stemX = getStemX(80, midi);
  const { y1, y2 } = getStemYRange(midi, y);
  const noteName = midiToNote(midi);

  return (
    <svg width={200} height={245} viewBox={`0 0 ${svgWidth} ${svgHeight}`} style={{ background: 'white', border: '2px solid #ddd', borderRadius: 12, boxShadow: '0 2px 8px rgba(0,0,0,0.1)', display: 'block', margin: '0 auto' }}>
      <rect width={svgWidth} height={svgHeight} fill="white" />
      {staffLineY.map((lineY, i) => <line key={i} x1={15} y1={lineY} x2={145} y2={lineY} stroke="#e0e0e0" strokeWidth="1" />)}
      <circle cx={80} cy={y} r={noteCircleRadius} fill={noteColor} />
      <line x1={stemX} y1={y1} x2={stemX} y2={y2} stroke={noteColor} strokeWidth={stemWidth} />
      <text x={svgWidth / 2} y={138} textAnchor="middle" fontSize={19} fontWeight="bold" fill="#333">{noteName}</text>
      {rating && <g><rect x={12} y={152} width={136} height={38} rx={10} fill={noteColor} opacity={0.16} /><text x={svgWidth / 2} y={179} textAnchor="middle" fontSize={21} fontWeight="bold" fill={noteColor} stroke="#fff" strokeWidth={3} paintOrder="stroke">{rating.label}</text></g>}
    </svg>
  );
}

// ── メインコンポーネント ──────────────────────────────────────────────────────
export default function App() {

  // ── アプリモード: 'setup' | 'practice' | 'admin' ──────────────────────────
  const [appMode,    setAppMode]    = useState('setup');
  const [studentId,  setStudentId]  = useState('');
  const [savedMsg,   setSavedMsg]   = useState('');

  // ── 練習 state ─────────────────────────────────────────────────────────────
  const [isPlaying,      setIsPlaying]      = useState(false);
  const [isReady,        setIsReady]        = useState(false);
  const [loadError,      setLoadError]      = useState(null);
  const [currentTime,    setCurrentTime]    = useState(0);
  const [duration,       setDuration]       = useState(0);
  const [volumes,        setVolumes]        = useState(INITIAL_VOLUMES);
  const [songs,          setSongs]          = useState([]);
  const [selectedSongId, setSelectedSongId] = useState(null);
  const [micFreq,        setMicFreq]        = useState(null);
  const [selectedPart,   setSelectedPart]   = useState('soprano');
  const [difficulty,     setDifficulty]     = useState('normal');
  const [debugMode,      setDebugMode]      = useState(false);
  const [pitchHistory,   setPitchHistory]   = useState([]);
  const [noteResults,    setNoteResults]    = useState([]);

  // ── 音楽・ピッチ refs ─────────────────────────────────────────────────────
  const playersRef                = useRef({});
  const rafRef                    = useRef(null);
  const isDraggingRef             = useRef(false);
  const analyserRef               = useRef(null);
  const dataArrayRef              = useRef(null);
  const micFreqRef                = useRef(null);
  const lastVoiceAtRef            = useRef(0);
  const notesRef                  = useRef({});
  const pitchHistoryRef           = useRef([]);
  const currentTargetMidiRef      = useRef(null);
  const currentNoteDiffValuesRef  = useRef([]);
  const currentNoteStartTimeRef   = useRef(null);
  const currentNoteEndTimeRef     = useRef(null);
  const difficultyRef             = useRef(difficulty);

  // ── セッション管理 refs ───────────────────────────────────────────────────
  const currentSessionIdRef   = useRef(null);
  const sessionStartTimeRef   = useRef(null);
  const totalPlaySecondsRef   = useRef(0);
  const lastPlayStartRef      = useRef(null);
  const noteIndexCounterRef   = useRef(0);

  // difficulty state → ref 同期
  useEffect(() => { difficultyRef.current = difficulty; }, [difficulty]);

  // ── songs.json 取得 ───────────────────────────────────────────────────────
  useEffect(() => {
    fetch(`${import.meta.env.BASE_URL}songs/songs.json`)
      .then(res => res.json())
      .then(data => {
        setSongs(data);
        if (data.length > 0) setSelectedSongId(data[0].id);
      })
      .catch(err => setLoadError(String(err)));
  }, []);

  // ── 曲変更時に Player を再ロード ─────────────────────────────────────────
  useEffect(() => {
    if (!selectedSongId || songs.length === 0) return;

    setIsReady(false);
    setCurrentTime(0);
    setNoteResults([]);
    Tone.Transport.stop();

    Object.values(playersRef.current).forEach(p => p.dispose());

    const song = songs.find(s => s.id === selectedSongId);
    if (!song) return;

    const folder = song.folder;
    const players = {};

    TRACKS.forEach(({ id }) => {
      const url = `${import.meta.env.BASE_URL}songs/${folder}/${id}.mp3`;
      const player = new Tone.Player(url).toDestination();
      player.sync().start(0);
      players[id] = player;
    });

    playersRef.current = players;

    Promise.all([
      fetch(`${import.meta.env.BASE_URL}songs/${folder}/Soprano.json`).then(r => r.json()),
      fetch(`${import.meta.env.BASE_URL}songs/${folder}/Alto.json`).then(r => r.json()),
    ])
      .then(([soprano, alto]) => {
        notesRef.current = { soprano: soprano.notes, alto: alto.notes };
      })
      .catch(() => { notesRef.current = {}; });

    Tone.loaded()
      .then(() => {
        const maxDur = Math.max(...Object.values(players).map(p => p.buffer.duration));
        setDuration(maxDur);
        setIsReady(true);
      })
      .catch(err => setLoadError(String(err)));

    return () => {
      Tone.Transport.stop();
      Tone.Transport.cancel();
      Object.values(players).forEach(p => p.dispose());
    };
  }, [selectedSongId, songs]);

  // ── RAF ループ: 再生位置 + マイク周波数更新 + ノート単位評価 + ストレージ保存 ──
  useEffect(() => {
    const tick = () => {
      let freq = null;

      // 無音が0.3秒以上続いたらマイク周波数をクリアする（古い判定ラベルの残留防止）
      if (micFreqRef.current !== null && Date.now() - lastVoiceAtRef.current > 300) {
        micFreqRef.current = null;
        setMicFreq(null);
      }

      if (!isDraggingRef.current) {
        setCurrentTime(Tone.Transport.seconds);
      }

      const analyser = analyserRef.current;
      const dataArray = dataArrayRef.current;
      if (analyser && dataArray) {
        analyser.getFloatTimeDomainData(dataArray);
        freq = autoCorrelate(dataArray, analyser.context.sampleRate);
        if (freq !== null) {
          lastVoiceAtRef.current = Date.now();
          micFreqRef.current = freq;
          setMicFreq(freq);

          if (selectedPart !== 'none') {
            const notes = notesRef.current[selectedPart];
            const targetMidi = getTargetMidi(notes, Tone.Transport.seconds);
            if (targetMidi !== null) {
              const targetFreq = midiToFreq(targetMidi);
              const diffSemitones = 12 * Math.log2(freq / targetFreq);
              const newHistory = [...pitchHistoryRef.current, { time: Tone.Transport.seconds, diffSemitones }];
              if (newHistory.length > 300) newHistory.shift();
              pitchHistoryRef.current = newHistory;
              setPitchHistory(newHistory);
            }
          }
        }
      }

      // ── ノート単位評価 ──────────────────────────────────────────────────
      if (selectedPart !== 'none') {
        const notes = notesRef.current[selectedPart];
        const currentTargetMidi = getTargetMidi(notes, Tone.Transport.seconds);
        const currentDiffObj = DIFFICULTIES.find(d => d.id === difficultyRef.current) || DIFFICULTIES[1];

        let noteEndTime = null;
        if (currentTargetMidi !== null) {
          const currentNote = notes?.find(n => Tone.Transport.seconds >= n.start && Tone.Transport.seconds < n.end);
          if (currentNote) noteEndTime = currentNote.end;
        }

        const targetChanged = currentTargetMidi !== currentTargetMidiRef.current;
        const noteEnded = currentTargetMidiRef.current !== null &&
                          currentNoteEndTimeRef.current !== null &&
                          Tone.Transport.seconds >= currentNoteEndTimeRef.current;

        if (targetChanged || noteEnded) {
          // 直前ノートの確定
          if (currentTargetMidiRef.current !== null && currentNoteDiffValuesRef.current.length > 0) {
            const avgDiff = calculateTrimmedMean(currentNoteDiffValuesRef.current);
            const rating = getRatingFromDiffSemitones(avgDiff, currentDiffObj.tolerance);
            const noteDuration = (currentNoteEndTimeRef.current || 0) - (currentNoteStartTimeRef.current || 0);

            if (noteDuration >= 0.15 && rating) {
              // UI 表示用
              const newNoteResult = {
                midi: currentTargetMidiRef.current,
                noteName: midiToNote(currentTargetMidiRef.current),
                avgDiff,
                rating,
              };
              setNoteResults(prev => {
                const updated = [...prev, newNoteResult];
                if (updated.length > 20) updated.shift();
                return updated;
              });

              // localStorage 保存（セッション中のみ）
              if (currentSessionIdRef.current) {
                saveNoteResult({
                  sessionId: currentSessionIdRef.current,
                  noteIndex: noteIndexCounterRef.current,
                  targetMidi: currentTargetMidiRef.current,
                  ratingLabel: rating.label,
                  avgDiffSemitones: parseFloat(avgDiff.toFixed(3)),
                });
                noteIndexCounterRef.current += 1;
              }
            }
          }

          // 新ノート開始
          if (currentTargetMidi !== null) {
            currentTargetMidiRef.current = currentTargetMidi;
            currentNoteDiffValuesRef.current = [];
            currentNoteStartTimeRef.current = Tone.Transport.seconds;
            currentNoteEndTimeRef.current = noteEndTime;
          } else {
            currentTargetMidiRef.current = null;
            currentNoteDiffValuesRef.current = [];
            currentNoteStartTimeRef.current = null;
            currentNoteEndTimeRef.current = null;
          }
        }

        if (freq !== null && currentTargetMidi !== null) {
          const targetFreq = midiToFreq(currentTargetMidi);
          const diff = 12 * Math.log2(freq / targetFreq);
          currentNoteDiffValuesRef.current.push(diff);
        }
      }

      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);
    return () => { if (rafRef.current) cancelAnimationFrame(rafRef.current); };
  }, [selectedPart, difficulty]);

  // ── AudioContext 起動 ─────────────────────────────────────────────────────
  const ensureAudioContext = useCallback(async () => {
    if (Tone.getContext().state !== 'running') await Tone.start();
  }, []);

  // ── マイク初期化 ──────────────────────────────────────────────────────────
  const initMic = useCallback(async () => {
    if (analyserRef.current) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const rawCtx = Tone.getContext().rawContext;
      const source = rawCtx.createMediaStreamSource(stream);
      const analyser = rawCtx.createAnalyser();
      analyser.fftSize = 2048;
      source.connect(analyser);
      analyserRef.current = analyser;
      dataArrayRef.current = new Float32Array(analyser.fftSize);
    } catch (err) {
      console.warn('マイク初期化失敗:', err);
    }
  }, []);

  // ── 再生時間の計測ヘルパー ────────────────────────────────────────────────
  const accumulatePlayTime = useCallback(() => {
    if (lastPlayStartRef.current !== null) {
      totalPlaySecondsRef.current += (Date.now() - lastPlayStartRef.current) / 1000;
      lastPlayStartRef.current = null;
    }
  }, []);

  // ── 再生 / 一時停止 ───────────────────────────────────────────────────────
  const handlePlayPause = useCallback(async () => {
    await ensureAudioContext();
    await initMic();

    if (Tone.Transport.state === 'started') {
      accumulatePlayTime();
      Tone.Transport.pause();
      setIsPlaying(false);
    } else {
      lastPlayStartRef.current = Date.now();
      Tone.Transport.start();
      setIsPlaying(true);
    }
  }, [ensureAudioContext, initMic, accumulatePlayTime]);

  // ── 停止（先頭リセット） ──────────────────────────────────────────────────
  const handleStop = useCallback(() => {
    accumulatePlayTime();
    Tone.Transport.stop();
    setIsPlaying(false);
    setCurrentTime(0);
  }, [accumulatePlayTime]);

  // ── シーク ────────────────────────────────────────────────────────────────
  const handleSeekChange = useCallback((e) => {
    const seekTo = Number(e.target.value);
    const wasPlaying = Tone.Transport.state === 'started';
    if (wasPlaying) Tone.Transport.pause();
    Tone.Transport.seconds = seekTo;
    setCurrentTime(seekTo);
    if (wasPlaying) Tone.Transport.start();
  }, []);

  const handleSeekPointerDown = useCallback(() => { isDraggingRef.current = true; }, []);
  const handleSeekPointerUp   = useCallback(() => { isDraggingRef.current = false; }, []);

  // ── 音量変更 ──────────────────────────────────────────────────────────────
  const handleVolumeChange = useCallback((id, val) => {
    setVolumes(prev => ({ ...prev, [id]: val }));
    if (playersRef.current[id]) playersRef.current[id].volume.value = val;
  }, []);

  // ── 難易度変更 ────────────────────────────────────────────────────────────
  const handleDifficultyChange = useCallback((difficultyId) => {
    setDifficulty(difficultyId);
  }, []);

  // ── セッション開始（セットアップ画面 → 練習画面） ────────────────────────
  const handleStartSession = useCallback(() => {
    currentSessionIdRef.current = generateSessionId();
    sessionStartTimeRef.current = new Date().toISOString();
    totalPlaySecondsRef.current = 0;
    lastPlayStartRef.current = null;
    noteIndexCounterRef.current = 0;
    setNoteResults([]);
    setPitchHistory([]);
    pitchHistoryRef.current = [];
    setAppMode('practice');
  }, []);

  // ── セッション終了（練習画面 → セットアップ画面） ────────────────────────
  const handleEndSession = useCallback(() => {
    accumulatePlayTime();
    Tone.Transport.stop();
    setIsPlaying(false);
    setCurrentTime(0);

    if (currentSessionIdRef.current) {
      const durationSeconds = Math.round(totalPlaySecondsRef.current);
      saveSession({
        sessionId:       currentSessionIdRef.current,
        studentId:       studentId.trim(),
        sessionDate:     sessionStartTimeRef.current,
        durationSeconds,
        songId:          selectedSongId,
        part:            selectedPart,
        difficulty:      difficulty,
      });
      const msg = `✅ 識別番号 ${studentId.trim()} のセッションを保存しました（練習時間: ${durationSeconds}秒）`;
      setSavedMsg(msg);
      setTimeout(() => setSavedMsg(''), 5000);
    }

    // リセット
    currentSessionIdRef.current = null;
    sessionStartTimeRef.current = null;
    totalPlaySecondsRef.current = 0;
    noteIndexCounterRef.current = 0;
    setNoteResults([]);
    setPitchHistory([]);
    pitchHistoryRef.current = [];
    setStudentId('');
    setAppMode('setup');
  }, [accumulatePlayTime, studentId, selectedSongId, selectedPart, difficulty]);

  const currentDiffObj = DIFFICULTIES.find(d => d.id === difficulty) || DIFFICULTIES[1];

  // ── スタイル ──────────────────────────────────────────────────────────────
  const section = { marginBottom: 24 };
  const labelSt = { display: 'block', fontSize: 17, marginBottom: 10, fontWeight: 'bold', color: '#333' };
  const inputSt = { width: '100%', minHeight: 60, padding: '16px 14px', fontSize: 19, borderRadius: 10, border: '2px solid #bbb', boxSizing: 'border-box', background: 'white' };

  // ────────────────────────────────────────────────────────────────────────────
  //  管理者画面
  // ────────────────────────────────────────────────────────────────────────────
  if (appMode === 'admin') {
    return <AdminView onClose={() => setAppMode('setup')} />;
  }

  // ────────────────────────────────────────────────────────────────────────────
  //  セットアップ画面
  // ────────────────────────────────────────────────────────────────────────────
  if (appMode === 'setup') {
    return (
      <div style={{ padding: 24, maxWidth: 480, margin: '0 auto', fontFamily: 'sans-serif', fontSize: 16 }}>
        <h1 style={{ fontSize: 26, marginBottom: 28, color: '#222', textAlign: 'center' }}>🎵 音取りくん</h1>

        {/* 保存完了メッセージ */}
        {savedMsg && (
          <div style={{ background: '#e8f5e9', border: '1px solid #a5d6a7', borderRadius: 6, padding: '12px 16px', marginBottom: 20, color: '#2e7d32', fontSize: 14 }}>
            {savedMsg}
          </div>
        )}

        {loadError && (
          <p style={{ color: 'red', background: '#fff0f0', padding: 12, borderRadius: 6 }}>
            読み込みエラー: {loadError}
          </p>
        )}

        {/* 識別番号入力 */}
        <div style={section}>
          <label style={labelSt}>
            識別番号 <span style={{ color: '#c00' }}>*</span>
          </label>
          <input
            type="text"
            value={studentId}
            onChange={e => setStudentId(e.target.value)}
            placeholder="例: S001"
            style={{ ...inputSt, fontSize: 24, padding: '18px 14px', textAlign: 'center', letterSpacing: 2, fontWeight: 'bold', border: '3px solid #3c7ac8' }}
            inputMode="text"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            autoCapitalize="characters"
          />
          <p style={{ fontSize: 14, color: '#666', marginTop: 8, textAlign: 'center' }}>
            氏名は入力しないでください。識別番号のみ入力します。
          </p>
        </div>

        {/* 曲選択 */}
        <div style={section}>
          <label style={labelSt}>曲選択</label>
          {songs.length === 0 ? (
            <p style={{ color: '#888', fontSize: 14 }}>音源を読み込み中...</p>
          ) : (
            <select
              value={selectedSongId || ''}
              onChange={e => setSelectedSongId(e.target.value)}
              style={inputSt}
            >
              {songs.map(song => (
                <option key={song.id} value={song.id}>{song.title}</option>
              ))}
            </select>
          )}
        </div>

        {/* 判定パート */}
        <div style={section}>
          <label style={labelSt}>練習パート</label>
          <select
            value={selectedPart}
            onChange={e => setSelectedPart(e.target.value)}
            style={inputSt}
          >
            <option value="none">判定しない（ピッチ非表示）</option>
            <option value="soprano">ソプラノ</option>
            <option value="alto">アルト</option>
          </select>
        </div>

        {/* 難易度 */}
        {selectedPart !== 'none' && (
          <div style={section}>
            <label style={labelSt}>難易度</label>
            <div style={{ display: 'flex', gap: 12 }}>
              {DIFFICULTIES.map(d => (
                <button
                  key={d.id}
                  onClick={() => handleDifficultyChange(d.id)}
                  aria-pressed={difficulty === d.id}
                  style={{
                    flex: 1, minHeight: 68, padding: '16px 0', fontSize: 30, lineHeight: 1.2,
                    background: difficulty === d.id ? '#ff9800' : '#f0f0f0',
                    color: difficulty === d.id ? 'white' : '#aaa',
                    border: difficulty === d.id ? '3px solid #e65100' : '3px solid #ddd', borderRadius: 12, cursor: 'pointer',
                    fontWeight: 'bold',
                    boxShadow: difficulty === d.id ? '0 3px 8px rgba(230,81,0,0.4)' : 'none',
                    transition: 'all 0.2s',
                  }}
                >
                  {d.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* 練習開始ボタン */}
        <div style={section}>
          <button
            onClick={handleStartSession}
            disabled={!studentId.trim() || !isReady}
            style={{
              width: '100%', minHeight: 72, padding: '22px 0', fontSize: 23,
              background: (studentId.trim() && isReady) ? '#3c7ac8' : '#ccc',
              color: 'white', border: 'none', borderRadius: 14,
              boxShadow: (studentId.trim() && isReady) ? '0 4px 12px rgba(60,122,200,0.45)' : 'none',
              cursor: (studentId.trim() && isReady) ? 'pointer' : 'not-allowed',
              fontWeight: 'bold', transition: 'background 0.2s',
            }}
          >
            {!isReady && songs.length > 0 ? '⏳ 音源を読み込み中...' : '▶ 練習を開始する'}
          </button>
          {!studentId.trim() && (
            <p style={{ fontSize: 15, fontWeight: 'bold', color: '#c00', marginTop: 10, textAlign: 'center' }}>
              識別番号を入力してから開始してください。
            </p>
          )}
        </div>

        {/* 管理者画面ボタン */}
        <div style={{ marginTop: 40, textAlign: 'center' }}>
          <button
            onClick={() => setAppMode('admin')}
            style={{
              padding: '8px 20px', fontSize: 13,
              background: 'transparent', color: '#888',
              border: '1px solid #ccc', borderRadius: 6, cursor: 'pointer',
            }}
          >
            🔑 管理者画面
          </button>
        </div>
      </div>
    );
  }

  // ────────────────────────────────────────────────────────────────────────────
  //  練習画面
  // ────────────────────────────────────────────────────────────────────────────
  return (
    <div style={{ padding: 24, maxWidth: 480, margin: '0 auto', fontFamily: 'sans-serif', fontSize: 16 }}>
      {/* 子ども向け：スライダーのつまみを大きく掴みやすくする */}
      <style>{`
        input[type="range"].kid-slider { -webkit-appearance: none; appearance: none; width: 100%; height: 36px; background: transparent; touch-action: none; cursor: pointer; }
        input[type="range"].kid-slider::-webkit-slider-runnable-track { height: 10px; border-radius: 5px; background: #cfd8dc; }
        input[type="range"].kid-slider::-webkit-slider-thumb { -webkit-appearance: none; width: 34px; height: 34px; margin-top: -12px; border-radius: 50%; background: #3c7ac8; border: 3px solid white; box-shadow: 0 2px 6px rgba(0,0,0,0.3); }
        input[type="range"].kid-slider::-moz-range-track { height: 10px; border-radius: 5px; background: #cfd8dc; }
        input[type="range"].kid-slider::-moz-range-thumb { width: 28px; height: 28px; border-radius: 50%; background: #3c7ac8; border: 3px solid white; box-shadow: 0 2px 6px rgba(0,0,0,0.3); }
        input[type="range"].kid-slider-own::-webkit-slider-runnable-track { height: 14px; border-radius: 7px; background: #a5d6a7; }
        input[type="range"].kid-slider-own::-webkit-slider-thumb { width: 44px; height: 44px; margin-top: -15px; background: #2e7d32; }
        input[type="range"].kid-slider-own::-moz-range-track { height: 14px; border-radius: 7px; background: #a5d6a7; }
        input[type="range"].kid-slider-own::-moz-range-thumb { width: 38px; height: 38px; background: #2e7d32; }
        input[type="range"].kid-slider-sub { opacity: 0.75; }
        input[type="range"].kid-slider-sub::-webkit-slider-thumb { width: 28px; height: 28px; margin-top: -9px; background: #90a4ae; }
        input[type="range"].kid-slider-sub::-moz-range-thumb { width: 22px; height: 22px; background: #90a4ae; }
      `}</style>

      {/* セッション情報バナー */}
      <div style={{ background: '#e3f2fd', border: '1px solid #90caf9', borderRadius: 8, padding: '10px 16px', marginBottom: 20, display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <div>
          <span style={{ fontSize: 12, color: '#1565c0', fontWeight: 'bold' }}>識別番号: </span>
          <span style={{ fontSize: 16, color: '#1565c0', fontWeight: 'bold' }}>{studentId}</span>
          <span style={{ fontSize: 12, color: '#1976d2', marginLeft: 12 }}>
            {songs.find(s => s.id === selectedSongId)?.title || '—'}
            {' / '}
            {selectedPart === 'none' ? '判定なし' : selectedPart === 'soprano' ? 'ソプラノ' : 'アルト'}
          </span>
        </div>
        <div style={{ fontSize: 12, color: '#64b5f6' }}>
          ID: {currentSessionIdRef.current?.slice(-9) || '—'}
        </div>
      </div>

      {!isReady && !loadError && (
        <p style={{ color: '#888' }}>音源を読み込み中...</p>
      )}

      {loadError && (
        <p style={{ color: 'red', background: '#fff0f0', padding: 12, borderRadius: 6 }}>
          読み込みエラー: {loadError}
        </p>
      )}

      {isReady && (
        <>
          {/* 難易度選択 */}
          {selectedPart !== 'none' && (
            <div style={section}>
              <span style={labelSt}>難易度</span>
              <div style={{ display: 'flex', gap: 12, justifyContent: 'center' }}>
                {DIFFICULTIES.map(d => (
                  <button
                    key={d.id}
                    onClick={() => handleDifficultyChange(d.id)}
                    aria-pressed={difficulty === d.id}
                    style={{
                      flex: 1, minHeight: 68, padding: '16px 0', fontSize: 30, lineHeight: 1.2,
                      background: difficulty === d.id ? '#ff9800' : '#f0f0f0',
                      color: difficulty === d.id ? 'white' : '#aaa',
                      border: difficulty === d.id ? '3px solid #e65100' : '3px solid #ddd', borderRadius: 12, cursor: 'pointer',
                      fontWeight: 'bold',
                      boxShadow: difficulty === d.id ? '0 3px 8px rgba(230,81,0,0.4)' : 'none',
                      transition: 'all 0.2s',
                    }}
                  >
                    {d.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* 再生 / 停止ボタン */}
          <div style={{ ...section, display: 'flex', gap: 12 }}>
            <button onClick={handlePlayPause} style={{ flex: 2, minHeight: 72, padding: '18px 0', fontSize: 24, fontWeight: 'bold', background: isPlaying ? '#ff9800' : '#3ca83c', color: 'white', border: 'none', borderRadius: 14, cursor: 'pointer', boxShadow: '0 4px 12px rgba(0,0,0,0.25)' }}>
              {isPlaying ? '⏸ 一時停止' : '▶ 再生'}
            </button>
            <button onClick={handleStop} style={{ flex: 1, minHeight: 72, padding: '18px 0', fontSize: 20, fontWeight: 'bold', background: '#eceff1', color: '#37474f', border: '2px solid #b0bec5', borderRadius: 14, cursor: 'pointer' }}>
              ⏹ 停止
            </button>
          </div>

          {/* 音符カード表示 */}
          {selectedPart !== 'none' && (
            <>
              {(() => {
                const notes = notesRef.current[selectedPart];
                const targetMidi = getTargetMidi(notes, currentTime);
                const rating = getPitchRating(micFreq, targetMidi, currentDiffObj.tolerance);
                return (
                  <div style={section}>
                    <NoteCard midi={targetMidi} rating={rating} />
                    <div style={{ margin: '12px auto 0', maxWidth: 360, background: rating ? rating.color : '#bbb', color: 'white', fontSize: 29, fontWeight: 'bold', textAlign: 'center', padding: '16px', borderRadius: 14, transition: 'background 0.15s' }}>
                      {rating ? rating.label : '♪ うたってみよう'}
                    </div>
                  </div>
                );
              })()}

              {/* デバッグモード */}
              <div style={{ ...section, display: 'flex', gap: 8 }}>
                <button
                  onClick={() => setDebugMode(!debugMode)}
                  style={{ padding: '8px 16px', fontSize: 13, background: debugMode ? '#3ca83c' : '#ccc', color: 'white', border: 'none', borderRadius: 4, cursor: 'pointer' }}
                >
                  {debugMode ? '🔍 デバッグ: ON' : '⚙️ デバッグ: OFF'}
                </button>
              </div>

              {debugMode && (
                <div style={{ ...section, fontSize: 12, color: '#333', background: '#f0f0f0', padding: 12, borderRadius: 6, fontFamily: 'monospace', lineHeight: 1.8 }}>
                  {(() => {
                    const notes = notesRef.current[selectedPart];
                    const targetMidi = getTargetMidi(notes, currentTime);
                    const targetFreq = midiToFreq(targetMidi);
                    const centDiff = getCentDiff(micFreq, targetFreq);
                    const position = getMidiPosition(targetMidi);
                    return (
                      <>
                        <div>再生時刻: <strong>{currentTime.toFixed(2)}</strong> 秒</div>
                        <div>目標 MIDI: <strong>{targetMidi ?? '---'}</strong> {targetMidi !== null ? `(${midiToNote(targetMidi)})` : ''}</div>
                        <div>目標周波数: <strong>{targetFreq ? targetFreq.toFixed(2) : '---'}</strong> Hz</div>
                        <div>マイク周波数: <strong>{micFreq ? micFreq.toFixed(2) : '---'}</strong> Hz</div>
                        <div>セント差分: <strong>{centDiff ? centDiff.toFixed(1) : '---'}</strong> ¢</div>
                        <div>五線上の position: <strong>{position ?? '---'}</strong></div>
                        <div>難易度: <strong>{currentDiffObj.label}</strong> (許容幅: ±{currentDiffObj.tolerance} semitone)</div>
                        <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px solid #ccc' }}>ノート単位評価:</div>
                        <div>現在のノート diff 数: <strong>{currentNoteDiffValuesRef.current.length}</strong></div>
                        <div>保存済み音符数: <strong>{noteIndexCounterRef.current}</strong></div>
                        {currentNoteDiffValuesRef.current.length > 0 && (
                          <div>現在のノート中央80%平均: <strong>{calculateTrimmedMean(currentNoteDiffValuesRef.current).toFixed(2)}</strong></div>
                        )}
                      </>
                    );
                  })()}
                </div>
              )}

              {/* ピッチ履歴グラフ */}
              {pitchHistory.length > 0 && (
                <div style={{ ...section, background: '#f9f9f9', padding: 12, borderRadius: 6 }}>
                  <div style={{ fontSize: 13, fontWeight: 'bold', marginBottom: 16, color: '#333' }}>過去のピッチ</div>
                  <div style={{ position: 'relative', display: 'flex', alignItems: 'stretch', justifyContent: 'space-between', gap: 3, height: 120, background: 'white', padding: '8px', borderRadius: 4, border: '1px solid #ddd' }}>
                    {(() => {
                      const maxRange = 3.0;
                      const zoneHeightPercent = (currentDiffObj.tolerance / maxRange) * 100;
                      return (
                        <div style={{ position: 'absolute', left: 0, right: 0, top: `${50 - zoneHeightPercent / 2}%`, height: `${zoneHeightPercent}%`, background: 'rgba(60,168,60,0.1)', borderRadius: 2, pointerEvents: 'none' }} />
                      );
                    })()}
                    <div style={{ position: 'absolute', left: 0, right: 0, top: '50%', height: '2px', background: '#ddd', pointerEvents: 'none' }} />
                    {pitchHistory.slice(-30).map((p, i) => {
                      const maxRange = 3.0;
                      const normalizedDiff = p.diffSemitones / maxRange;
                      const barHeightPercent = Math.min(Math.abs(normalizedDiff) * 50, 50); // 半分の高さが上限（はみ出し防止）
                      const isHigher = p.diffSemitones > 0;
                      let barColor = '#ccc';
                      if (p.diffSemitones > currentDiffObj.tolerance + 1.0) barColor = '#e05050';
                      else if (p.diffSemitones > currentDiffObj.tolerance) barColor = '#e09050';
                      else if (p.diffSemitones > -currentDiffObj.tolerance) barColor = '#3ca83c';
                      else if (p.diffSemitones > -currentDiffObj.tolerance - 1.0) barColor = '#5090e0';
                      else barColor = '#a050e0';
                      return (
                        <div key={i} style={{ flex: 1, position: 'relative', height: '100%' }}>
                          <div style={{ position: 'absolute', left: 0, right: 0, top: isHigher ? `${50 - barHeightPercent}%` : '50%', height: `${barHeightPercent}%`, background: barColor, borderRadius: 2, opacity: 0.85 }} />
                        </div>
                      );
                    })}
                  </div>
                  <div style={{ fontSize: 12, color: '#666', marginTop: 12, display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                    {[['#3ca83c', 'いいね！'], ['#e05050', '高い'], ['#5090e0', '低い']].map(([color, label]) => (
                      <span key={label} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span style={{ display: 'inline-block', width: 12, height: 12, background: color, borderRadius: 2 }} />
                        {label}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {/* ノート単位評価 */}
              {noteResults.length > 0 && (
                <div style={{ ...section, background: '#f9f9f9', padding: 12, borderRadius: 6 }}>
                  <div style={{ fontSize: 13, fontWeight: 'bold', marginBottom: 12, color: '#333' }}>音符ごとの評価</div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    {noteResults.map((noteResult, i) => {
                      const ratingEmoji = noteResult.rating.label === 'いいね！' ? '✅' :
                                          noteResult.rating.label.includes('少し') ? '🟡' :
                                          (noteResult.rating.label === '高い' || noteResult.rating.label === '低い') ? '⚠️' : '❓';
                      return (
                        <div key={i} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', minWidth: 60, padding: '8px 12px', background: 'white', border: `2px solid ${noteResult.rating.color}`, borderRadius: 6, textAlign: 'center' }}>
                          <div style={{ fontSize: 14, fontWeight: 'bold', color: '#333' }}>{noteResult.noteName}</div>
                          <div style={{ fontSize: 16, marginTop: 2 }}>{ratingEmoji}</div>
                          <div style={{ fontSize: 14, fontWeight: 'bold', color: noteResult.rating.color, marginTop: 4 }}>{noteResult.rating.label}</div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </>
          )}

          {/* 再生位置スライダー */}
          <div style={section}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 16, fontWeight: 'bold', marginBottom: 4, color: '#37474f' }}>
              <span>{formatTime(currentTime)}</span>
              <span>{formatTime(duration)}</span>
            </div>
            <input
              className="kid-slider"
              type="range" min={0} max={duration} step={0.5}
              value={Math.min(currentTime, duration)}
              onChange={handleSeekChange}
              onPointerDown={handleSeekPointerDown}
              onPointerUp={handleSeekPointerUp}
            />
          </div>

          {/* トラック音量スライダー */}
          {TRACKS.map(t => {
            const isOwnPart = t.id === selectedPart;
            return (
            <div key={t.id} style={isOwnPart ? { ...section, background: '#e8f5e9', border: '2px solid #a5d6a7', borderRadius: 12, padding: '14px 16px 8px' } : { ...section, padding: '0 16px' }}>
              <span style={isOwnPart
                ? { display: 'block', fontSize: 19, marginBottom: 6, fontWeight: 'bold', color: '#2e7d32' }
                : { display: 'block', fontSize: 14, marginBottom: 4, fontWeight: 'bold', color: '#78909c' }}>
                {isOwnPart ? `🎤 じぶんのパート（${t.label}）` : t.label}: {volumes[t.id] === -40 ? '最小' : `${volumes[t.id]} dB`}
              </span>
              <input
                className={isOwnPart ? 'kid-slider kid-slider-own' : 'kid-slider kid-slider-sub'}
                type="range" min={-40} max={6} step={1}
                value={volumes[t.id]}
                onChange={e => handleVolumeChange(t.id, Number(e.target.value))}
              />
            </div>
            );
          })}
        </>
      )}

      {/* 練習終了ボタン */}
      <div style={{ marginTop: 32, paddingTop: 20, borderTop: '2px solid #eee' }}>
        <button
          onClick={handleEndSession}
          style={{
            width: '100%', minHeight: 68, padding: '18px 0', fontSize: 20,
            background: '#e53935', color: 'white', border: 'none',
            borderRadius: 14, cursor: 'pointer', fontWeight: 'bold',
          }}
        >
          ✅ 練習を終了してデータを保存する
        </button>
        <p style={{ fontSize: 12, color: '#888', textAlign: 'center', marginTop: 8 }}>
          押すとセッションデータが保存され、次の児童のセットアップ画面に戻ります。
        </p>
      </div>
    </div>
  );
}

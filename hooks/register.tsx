import { atom, read, update } from 'claude-code'
import type { Register, Timer } from 'claude-code'

import type { Activity, Board, Step, StepStatus } from '../types'

const PLAN_TOOL = 'mcp__ccd_turn__update_plan'
const OWN_TOOL = 'mcp__gorev-paneli__gorev'
const STALL_MS = 45_000
const ALARM_MS = 120_000
const HARD_MS = 5 * 60 * 1000
// A band with no list and no tool call yet that hears nothing is waiting on a
// turn that never came (a background task finishing, a message folded into
// another turn): it rests instead of spinning for minutes.
const EMPTY_MS = 30_000
const FRESH_MS = 6_000

// Colour means one thing: green done, blue running, red trouble, grey waiting.
const G = '#34c46a'
const B = '#3b82f6'
const R = '#ef4b3a'

// Change the tag when Board's fields change: it declines what an earlier
// version stored, which outlives a reload.
const EMPTY: Board = {
  steps: [],
  activity: [],
  turnStartedAt: null,
  turnSeconds: null,
  lastEventAt: null,
  isWorking: false,
  endReason: null,
  now: 0,
}
// One board per session: a band shows only its own chat's work.
const BOARD = { plugin: 'gorev-paneli', key: 'board' } as const
const isOpen = atom({ plugin: 'gorev-paneli', key: 'isOpen' } as const, false, { shape: 'open-1' })
const isMuted = atom({ plugin: 'gorev-paneli', key: 'isMuted' } as const, false, { shape: 'muted-1' })

type RawStep = { content?: string; status?: string; activeForm?: string; session?: string }
type History = Record<string, { avg: number; n: number }>
type Health = 'ok' | 'quiet' | 'alarm' | 'paused'
const PAUSE = '#d9a521'
// Pressable text: its own colour, apart from the status colours and the plain text.
const ACTION = '#b9a4ff'

let isSetUp = false
// Per session: the clock, the stall warning, and "the turn is over" (set the
// moment a turn ends, so a tick already in flight cannot write it back to
// "working" with the state it read before).
type Flags = { timer: Timer | null; isWarned: boolean; isTurnOver: boolean; agents: number; bg: number }
const flagsBySession = new Map<string, Flags>()
let isPlayerUp = false
// What earlier sessions learned: how long a step like this one takes.
let history: History = {}

const asStatus = (s: unknown): StepStatus =>
  s === 'completed' || s === 'in_progress' ? s : 'pending'

const fmt = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000))
  return s >= 60 ? `${Math.floor(s / 60)}dk ${s % 60}sn` : `${s}sn`
}

const short = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text

// "Fuzz testi (ücretsiz)" and "fuzz testi" share one history entry.
const keyOf = (content: string) =>
  content
    .toLowerCase()
    .replace(/\(.*?\)/g, '')
    .replace(/[^a-zçğıöşü ]/g, '')
    .trim()
    .slice(0, 40)

const took = (s: Step) => (s.startedAt && s.doneAt ? s.doneAt - s.startedAt : 0)

const estimate = (s: Step, steps: Step[]): number | null => {
  const known = history[keyOf(s.content)]
  if (known) return known.avg
  const finished = steps.filter(x => x.status === 'completed' && took(x) > 0)
  if (finished.length === 0) return null
  return finished.reduce((sum, x) => sum + took(x), 0) / finished.length
}

const remaining = (steps: Step[], now: number): number | null => {
  let total = 0
  let isKnown = false
  for (const s of steps) {
    if (s.status === 'completed') continue
    const est = estimate(s, steps)
    if (est === null) continue
    isKnown = true
    total +=
      s.status === 'in_progress' && s.startedAt ? Math.max(0, est - (now - s.startedAt)) : est
  }
  return isKnown ? total : null
}

const MAX_STEPS = 12
const clean = (t: unknown) =>
  String(t ?? '')
    .replace(/<\/?(?:antml:\w+|recap|ask|actions|blocked|parameter|invoke)\b[^>]*>[\s\S]*$/, '')
    .trim()

const SESSION = /^[a-z0-9](?:[a-z0-9-]{0,22}[a-z0-9])?$/

const replace = (old: Step[], raw: RawStep[], now: number): Step[] =>
  raw
    .map(r => ({ r, content: clean(r.content ?? r.activeForm) }))
    .filter(x => x.content !== '')
    .slice(0, MAX_STEPS)
    .map(({ r, content }) => {
    const status = asStatus(r.status)
    const prev = old.find(s => s.content === content)
    return {
      content,
      status,
      startedAt: status === 'pending' ? null : (prev?.startedAt ?? now),
      doneAt: status === 'completed' ? (prev?.doneAt ?? now) : null,
      ...(typeof r.session === 'string' && SESSION.test(r.session) ? { session: r.session } : {}),
    }
  })

const plan = (steps: Step[], input: Record<string, unknown>, now: number): Step[] => {
  if (Array.isArray(input.items)) {
    return replace(steps, input.items as RawStep[], now)
  }
  const next = steps.map(s => ({ ...s }))
  const finish = (s: Step) => {
    s.status = 'completed'
    s.doneAt = s.doneAt ?? now
    s.startedAt = s.startedAt ?? now
  }
  if (Array.isArray(input.done)) {
    for (const n of input.done as number[]) {
      const st = Number.isInteger(n) && n >= 1 ? next[n - 1] : undefined
      if (st) finish(st)
    }
  }
  const startAt =
    typeof input.start === 'number' && Number.isInteger(input.start) ? next[input.start - 1] : undefined
  if (startAt) {
    startAt.status = 'in_progress'
    startAt.startedAt = now
    startAt.doneAt = null
  }
  if (input.advance === true || input.advance === 'true') {
    const at = next.findIndex(x => x.status === 'in_progress')
    if (at >= 0) finish(next[at])
    const after = next.findIndex((x, i) => i > at && x.status === 'pending')
    const nxt = next[after >= 0 ? after : next.findIndex(x => x.status === 'pending')]
    if (nxt) {
      nxt.status = 'in_progress'
      nxt.startedAt = now
    }
  }
  return next
}

const describe = (tool: string, input: Record<string, unknown>): string => {
  const pick = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : '')
  const target =
    pick('description') ||
    pick('command') ||
    pick('file_path') ||
    pick('pattern') ||
    pick('url') ||
    pick('query') ||
    pick('prompt')
  const name = tool.replace(/^mcp__[^_]+(?:_[^_]+)*?__/, '')
  return target ? `${name}  ${short(target.replace(/\s+/g, ' '), 70)}` : name
}

// ---- Symbols ----------------------------------------------------------------
// The step's text picks its symbol; no match keeps the number.
const ICON_PATHS: Record<string, string> = {
  search: '<circle cx="10.5" cy="10.5" r="6"/><path d="M15 15l5 5"/>',
  shield: '<path d="M12 3l7 3v5.2c0 4.4-3 7.8-7 9.8-4-2-7-5.4-7-9.8V6z"/>',
  flask: '<path d="M9 3h6M10 3v6l-5 9.2A2 2 0 0 0 6.8 21h10.4a2 2 0 0 0 1.8-2.8L14 9V3"/><path d="M7.5 15h9"/>',
  bolt: '<path d="M13 2L4.5 13.5H11L10 22l9-12h-6.5z"/>',
  doc: '<path d="M7 3h7l5 5v13H7z"/><path d="M14 3v5h5M10 14.5l2 2 4-4"/>',
  code: '<path d="M8 7l-5 5 5 5M16 7l5 5-5 5M13.5 5l-3 14"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  file: '<path d="M7 3h7l5 5v13H7z"/><path d="M14 3v5h5M10 13h6M10 17h6"/>',
  pencil: '<path d="M4 20l4-1 11-11-3-3L5 16z"/><path d="M14 6l3 3"/>',
  trash: '<path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13M10 11v6M14 11v6"/>',
  download: '<path d="M12 4v11M7 11l5 5 5-5M5 20h14"/>',
  upload: '<path d="M12 20V9M7 13l5-5 5 5M5 4h14"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18"/>',
  terminal: '<path d="M4 5h16v14H4zM8 10l3 2-3 2M13 15h4"/>',
  database: '<ellipse cx="12" cy="6" rx="7" ry="3"/><path d="M5 6v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1"/>',
  box: '<path d="M12 3l8 4v10l-8 4-8-4V7z"/><path d="M4 7l8 4 8-4M12 11v10"/>',
  rocket: '<path d="M12 3c4 2 6 6 6 10l-3 3H9l-3-3c0-4 2-8 6-10z"/><circle cx="12" cy="10" r="1.6"/><path d="M9 16l-2 4 4-1M15 16l2 4-4-1"/>',
  branch: '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="9" r="2"/><path d="M6 7v10M18 11c0 4-6 3-12 6"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  image: '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="M4 18l5-5 4 4 3-3 4 4"/>',
  film: '<rect x="3" y="6" width="13" height="12" rx="2"/><path d="M16 11l5-3v8l-5-3"/>',
  sound: '<path d="M4 10v4h4l5 4V6L8 10zM16 9a4 4 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11"/>',
  mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/>',
  chat: '<path d="M4 5h16v11H9l-5 4z"/>',
  chart: '<path d="M4 20V5M4 20h16M8 16v-5M12 16V8M16 16v-3"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  list: '<path d="M9 6h11M9 12h11M9 18h11M4.5 6h.1M4.5 12h.1M4.5 18h.1"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="M11 12l9-9M16 8l3 3"/>',
  bug: '<rect x="8" y="8" width="8" height="11" rx="4"/><path d="M9 8a3 3 0 0 1 6 0M4 12h4M16 12h4M5 18l3-2M19 18l-3-2M5 6l3 2M19 6l-3 2"/>',
  wand: '<path d="M5 19L16 8M14 6l4 4M5 5v3M3.5 6.5h3M19 15v3M17.5 16.5h3"/>',
  diff: '<path d="M8 4v12M4 8l4-4 4 4M16 20V8M12 16l4 4 4-4"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  flag: '<path d="M6 21V4M6 5h11l-2 4 2 4H6"/>',
  check: '<circle cx="12" cy="12" r="9"/><path d="M8 12.5l3 3 5-6"/>',
  star: '<path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z"/>',
  wrench: '<path d="M15 6a4 4 0 0 0-5 5l-6 6 3 3 6-6a4 4 0 0 0 5-5l-3 3-3-3z"/>',
  calendar: '<rect x="4" y="5" width="16" height="15" rx="2"/><path d="M4 10h16M9 3v4M15 3v4"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 4-6 8-6s8 2 8 6"/>',
  cart: '<path d="M3 4h3l2 12h10l2-8H7"/><circle cx="10" cy="20" r="1.3"/><circle cx="17" cy="20" r="1.3"/>',
  cloud: '<path d="M7 18a4 4 0 0 1-.5-8A6 6 0 0 1 18 11a3.5 3.5 0 0 1-.5 7z"/>',
  refresh: '<path d="M20 11a8 8 0 0 0-14-4L4 9M4 4v5h5M4 13a8 8 0 0 0 14 4l2-2M20 20v-5h-5"/>',
  book: '<path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2zM4 19V5M8 7h7"/>',
  puzzle: '<path d="M10 4h4v3a2 2 0 1 1 0 4v3h-4v-3a2 2 0 1 0 0-4zM4 14h6v6H4zM14 14h6v6h-6z"/>',
  target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.2"/>',
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
}
// Specific words first, general ones last. Turkish and English, stems only.
const ICON_RULES: Array<[RegExp, string]> = [
  [/sertleş|güvenlik|kalkan|security|harden|audit|izin/i, 'shield'],
  [/şifre|parola|kilit|yetki|auth|login|giriş|password|lock/i, 'lock'],
  [/anahtar|token|secret|api key|\bkey\b/i, 'key'],
  [/hata ay|debug|böcek|\bbug\b|arıza/i, 'bug'],
  [/test|fuzz|doğrula|kontrol et|verify|validate|lint|denetle/i, 'flask'],
  [/tara|sızıntı|incele|araştır|\bara\b|bul|keşfet|search|scan|inspect|find|explore|oku/i, 'search'],
  [/saldırı|çalıştır|koş|başlat|\brun\b|execute|launch|start/i, 'bolt'],
  [/yayınla|deploy|dağıt|canlıya|release|publish|gönder/i, 'rocket'],
  [/\bgit\b|commit|branch|\bdal\b|merge|birleştir|\bpr\b|pull/i, 'branch'],
  [/indir|download|\bçek\b|fetch/i, 'download'],
  [/yükle\b|upload|aktar|export|dışa/i, 'upload'],
  [/\bsil\b|kaldır|temizle|delete|remove|clean|arşivle/i, 'trash'],
  [/kopyala|çoğalt|yedek|copy|clone|backup/i, 'copy'],
  [/karşılaştır|fark|diff|compare|değişiklik/i, 'diff'],
  [/yeniden|tekrar|güncelle|yenile|refresh|update|retry|sync|senkron/i, 'refresh'],
  [/klasör|dizin|folder|directory|taşı/i, 'folder'],
  [/rapor|belge|özet|summary|report|dokümant/i, 'doc'],
  [/dosya|\bfile\b|metin|\btext\b/i, 'file'],
  [/veritabanı|database|\bsql\b|tablo|kayıt|\bveri\b|\bdata\b/i, 'database'],
  [/\bağ\b|\bweb\b|site|internet|sayfa|tarayıcı|browser|\burl\b|http|\bdns\b/i, 'globe'],
  [/bağlantı|\blink\b|bağla|connect|webhook/i, 'link'],
  [/terminal|komut|kabuk|shell|bash|powershell|\bcli\b/i, 'terminal'],
  [/ayar|yapılandır|konfig|config|setup|kurulum|seçenek/i, 'gear'],
  [/paket|bağımlılık|kütüphane|package|\bnpm\b|\bpip\b|install|derle|build|bundle/i, 'box'],
  [/görsel|resim|fotoğraf|görüntü|ekran|image|photo|logo|ikon|tasarım|design|arayüz|sprite/i, 'image'],
  [/video|klip|kamera|sahne|montaj|render|animasyon|film/i, 'film'],
  [/\bses\b|müzik|seslen|anlatıcı|audio|sound|music|voice|efekt/i, 'sound'],
  [/konuş|mikrofon|kayıt al|transkript|altyazı|speech/i, 'mic'],
  [/mail|e-posta|eposta|bildirim/i, 'mail'],
  [/mesaj|sohbet|yanıt|cevap|\bbot\b|whatsapp|chat|reply/i, 'chat'],
  [/grafik|analiz|ölç|istatistik|metrik|chart|analy|benchmark|sayı/i, 'chart'],
  [/bekle|zamanla|süre|saat|dakika|wait|schedule|timer|cron/i, 'clock'],
  [/takvim|tarih|\bgün\b|plan(la)?\b|calendar/i, 'calendar'],
  [/ödeme|sipariş|fiyat|sepet|mağaza|satın|\bcart\b|order|\bpay\b|price/i, 'cart'],
  [/kullanıcı|müşteri|kişi|profil|hesap|\buser\b|customer|account/i, 'user'],
  [/bulut|cloud|sunucu|server|cloudflare|worker|hosting/i, 'cloud'],
  [/optimiz|iyileştir|güzelleştir|parlat|refactor|improve|polish|sadeleştir|hızlandır/i, 'wand'],
  [/düzenle|değiştir|yeniden yaz|\bedit\b|rewrite|revize|taslak/i, 'pencil'],
  [/onar|tamir|\bfix\b|repair|yama|patch|bakım/i, 'wrench'],
  [/öğren|ders|kitap|\bnot\b|bilgi|learn|study|book|wiki|notes/i, 'book'],
  [/hedef|amaç|karar|\bseç\b|öncelik|goal|target|decide|choose/i, 'target'],
  [/fikir|beyin|düşün|brainstorm|\bidea\b|öner/i, 'star'],
  [/entegre|eklenti|\bmod\b|plugin|extension|modül|uyum/i, 'puzzle'],
  [/kontrol listesi|görev|adım|madde|checklist|todo|\btask\b|liste/i, 'list'],
  [/bitir|tamamla|teslim|kapat|finish|\bdone\b|complete|final|yayın öncesi/i, 'flag'],
  [/onayla|tamam|kabul|approve|confirm|doğru/i, 'check'],
  [/yaz|kod|araç|oluştur|\bkur\b|ekle|düzelt|script|implement|geliştir|program|fonksiyon|function/i, 'code'],
]
// With `fallback` an arrow stands in when no word matches, so a step is never
// drawn blank; without it the row keeps its number.
const iconOf = (content: string, fallback = false): string | null => {
  for (const [rule, id] of ICON_RULES) if (rule.test(content)) return id
  return fallback ? 'arrow' : null
}
const glyph = (id: string | null, cx: number, cy: number, size: number, color: string) =>
  id
    ? `<g transform="translate(${(cx - size / 2).toFixed(1)} ${(cy - size / 2).toFixed(1)}) scale(${(size / 24).toFixed(3)})" ` +
      `fill="none" stroke="${color}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">${ICON_PATHS[id]}</g>`
    : ''

// ---- Svg builders (pure) ----------------------------------------------------
// A source changes only when the state does (a step moves, health changes, a
// step has just finished), never on the clock tick, so the frame is kept and
// its SMIL animations run on their own.
const TW = 480
const TH = 30
const GAP = 4

function timeline(steps: Step[], health: Health, freshIdx: number, isAllDone: boolean): string {
  const n = steps.length
  const minW = Math.max(6, Math.min(30, Math.floor((TW - GAP * (n - 1)) / Math.max(1, n))))
  const weight = steps.map(s =>
    Math.max(3000, s.status === 'completed' ? took(s) : (estimate(s, steps) ?? 20000)),
  )
  const total = weight.reduce((a, b) => a + b, 0)
  const spare = Math.max(0, TW - GAP * (n - 1) - minW * n)
  let x = 0
  let defs = ''
  let body = ''
  steps.forEach((s, i) => {
    const w = minW + (spare * (weight[i] ?? 0)) / total
    const cx = x + w / 2
    const ic = minW >= 22 ? iconOf(s.content, true) : null
    const accent = health === 'alarm' ? R : health === 'paused' ? PAUSE : B
    if (s.status === 'completed') {
      const rect = `<rect x="${x.toFixed(1)}" y="0" width="${w.toFixed(1)}" height="${TH}" rx="9" fill="${G}"`
      if (i === freshIdx) {
        body +=
          `<g transform="translate(${cx.toFixed(1)} ${TH / 2})"><g>` +
          `<animateTransform attributeName="transform" type="scale" values="0.8;1.25;1;1" keyTimes="0;0.22;0.4;1" dur="1.8s" repeatCount="indefinite" calcMode="spline" keySplines="0.34 1.56 0.64 1;0.34 1.56 0.64 1;0 0 1 1"/>` +
          `<g transform="translate(${(-cx).toFixed(1)} ${-TH / 2})">${rect}><animate attributeName="fill" from="${B}" to="${G}" dur="0.5s" fill="freeze"/></rect>${glyph(ic, cx, TH / 2, 16, '#fff')}</g></g></g>`
        body += Array.from({ length: 6 }, (_, k) => {
          const a = -Math.PI / 2 + ((k - 2.5) * Math.PI) / 4
          return (
            `<circle r="2.6" fill="${k % 2 ? '#fff' : G}" opacity="0">` +
            `<animateTransform attributeName="transform" type="translate" values="${cx.toFixed(1)} ${TH / 2};${(cx + Math.cos(a) * 26).toFixed(1)} ${(TH / 2 + Math.sin(a) * 22).toFixed(1)};${(cx + Math.cos(a) * 26).toFixed(1)} ${(TH / 2 + Math.sin(a) * 22).toFixed(1)}" keyTimes="0;0.5;1" dur="1.8s" repeatCount="indefinite" calcMode="spline" keySplines="0.16 1 0.3 1;0 0 1 1"/>` +
            `<animate attributeName="opacity" values="0;1;0;0" keyTimes="0;0.1;0.5;1" dur="1.8s" repeatCount="indefinite"/></circle>`
          )
        }).join('')
      } else if (isAllDone) {
        // Everything is done: the whole row bounces in a slow wave, forever.
        body +=
          `<g transform="translate(${cx.toFixed(1)} ${TH / 2})"><g>` +
          `<animateTransform attributeName="transform" type="scale" values="1;1.14;1;1" keyTimes="0;0.12;0.26;1" dur="2.8s" begin="${(i * 0.14).toFixed(2)}s" repeatCount="indefinite" calcMode="spline" keySplines="0.34 1.56 0.64 1;0.45 0 0.55 1;0 0 1 1"/>` +
          `<g transform="translate(${(-cx).toFixed(1)} ${-TH / 2})">${rect}/>${glyph(ic, cx, TH / 2, 16, '#fff')}</g></g></g>`
      } else {
        body += `${rect}/>${glyph(ic, cx, TH / 2, 16, '#fff')}`
      }
    } else if (s.status === 'in_progress') {
      defs += `<clipPath id="c${i}"><rect x="${x.toFixed(1)}" y="0" width="${w.toFixed(1)}" height="${TH}" rx="9"/></clipPath>`
      const lines = Array.from({ length: Math.ceil((w + TH) / 17) + 2 }, (_, k) => `M${(x - 34 + k * 17).toFixed(1)},${TH} l${TH},-${TH}`).join(' ')
      body +=
        `<rect x="${x.toFixed(1)}" y="0" width="${w.toFixed(1)}" height="${TH}" rx="9" fill="${accent}" fill-opacity="0.14"/>` +
        `<g clip-path="url(#c${i})"><g>` +
        (health === 'alarm' || health === 'paused'
          ? ''
          : `<animateTransform attributeName="transform" type="translate" from="0 0" to="17 0" dur="0.7s" repeatCount="indefinite"/>`) +
        `<path d="${lines}" stroke="${accent}" stroke-opacity="0.38" stroke-width="6" fill="none"/></g></g>` +
        `<rect x="${(x + 0.75).toFixed(1)}" y="0.75" width="${(w - 1.5).toFixed(1)}" height="${TH - 1.5}" rx="8.5" fill="none" stroke="${accent}" stroke-width="1.5"/>` +
        glyph(ic, cx, TH / 2, 16, '#fff')
    } else {
      body +=
        `<rect x="${(x + 0.75).toFixed(1)}" y="0.75" width="${(w - 1.5).toFixed(1)}" height="${TH - 1.5}" rx="8.5" fill="none" stroke="#555" stroke-width="1.3" stroke-dasharray="3 3"/>` +
        glyph(ic, cx, TH / 2, 16, '#777')
    }
    x += w + GAP
  })
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${TW} ${TH}" width="${TW}" height="${TH}"><defs>${defs}</defs>${body}</svg>`
}

function headIcon(kind: 'run' | 'alarm' | 'done' | 'paused'): string {
  const open = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 18 18" width="18" height="18">'
  if (kind === 'paused') {
    return `${open}<circle cx="9" cy="9" r="8" fill="none" stroke="${PAUSE}" stroke-width="1.6"/><rect x="6" y="5.5" width="2.2" height="7" rx="1" fill="${PAUSE}"/><rect x="9.8" y="5.5" width="2.2" height="7" rx="1" fill="${PAUSE}"/></svg>`
  }
  if (kind === 'done') {
    // The tick breathes in a slow loop.
    return (
      `${open}<g transform="translate(9 9)"><g>` +
      `<animateTransform attributeName="transform" type="scale" values="1;1.16;1;1" keyTimes="0;0.12;0.26;1" dur="2.8s" repeatCount="indefinite" calcMode="spline" keySplines="0.34 1.56 0.64 1;0.45 0 0.55 1;0 0 1 1"/>` +
      `<g transform="translate(-9 -9)"><circle cx="9" cy="9" r="8" fill="${G}"/><path d="M5.3 9.2l2.6 2.6 4.9-5.4" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></g></g></g></svg>`
    )
  }
  if (kind === 'alarm') return `${open}<circle cx="9" cy="9" r="7" fill="none" stroke="${R}" stroke-width="2.4"/></svg>`
  return (
    `${open}<circle cx="9" cy="9" r="7" fill="none" stroke="${B}" stroke-width="2.4" stroke-linecap="round" stroke-dasharray="17 34">` +
    `<animateTransform attributeName="transform" type="rotate" from="0 9 9" to="360 9 9" dur="0.8s" repeatCount="indefinite"/></circle></svg>`
  )
}

// One trace across the whole width (two pulses), ending on the baseline where
// it began. The pen draws it left to right, holds, then wipes it from the left:
// the first and the last frame are the same empty frame, so the loop never jumps.
const ECG_TRACE = 'M2,12 l8,0 l3,-8 l4,13 l4,-5 l14,0 l4,-5 l4,7 l4,-2 l37,0'
function heartbeat(health: Health, isWorking: boolean): string {
  const color = health === 'alarm' ? R : B
  const isBeating = isWorking && health === 'ok'
  const open = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 84 20" width="84" height="20">'
  if (!isBeating) {
    return `${open}<path d="M2,12 L82,12" fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round"/></svg>`
  }
  const dur = '2.6s'
  const draw = `keyTimes="0;0.5;0.74;0.96;1" dur="${dur}" repeatCount="indefinite"`
  return (
    // Butt caps: a round cap would draw a dot for the zero-length dash of the empty frame.
    `${open}<path d="${ECG_TRACE}" pathLength="100" fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="butt" stroke-linejoin="round" stroke-dasharray="100 100" stroke-dashoffset="100">` +
    `<animate attributeName="stroke-dashoffset" values="100;0;0;-100;-100" ${draw} calcMode="linear"/></path>` +
    // The pen tip: a dot that rides the leading edge while the line is drawn.
    `<circle r="2.4" fill="${color}" opacity="0">` +
    `<animateMotion path="${ECG_TRACE}" keyPoints="0;1;1;1;1" ${draw} calcMode="linear"/>` +
    `<animate attributeName="opacity" values="0;1;1;0;0" keyTimes="0;0.04;0.5;0.58;1" dur="${dur}" repeatCount="indefinite"/></circle></svg>`
  )
}

function rowIcon(id: string | null, status: StepStatus, n: number): string {
  const open = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 22 22" width="22" height="22">'
  const fill = status === 'completed' ? G : 'none'
  const stroke = status === 'in_progress' ? B : '#555'
  const color = status === 'completed' || status === 'in_progress' ? '#fff' : '#777'
  const frame =
    status === 'completed'
      ? `<rect width="22" height="22" rx="7" fill="${fill}"/>`
      : `<rect x="0.75" y="0.75" width="20.5" height="20.5" rx="6.5" fill="${status === 'in_progress' ? B + '22' : 'none'}" stroke="${stroke}" stroke-width="1.5"${status === 'pending' ? ' stroke-dasharray="3 3"' : ''}/>`
  const inner = id
    ? glyph(id, 11, 11, 14, color)
    : `<text x="11" y="15" text-anchor="middle" font-size="11" font-weight="700" fill="${color}" font-family="Segoe UI, sans-serif">${n}</text>`
  return `${open}${frame}${inner}</svg>`
}

function stop(F: Flags) {
  F.timer?.cancel()
  F.timer = null
}

// This session's id, board and flags (top-level so `$` may be passed in).
async function mine($: any) {
  let sid = 'main'
  try {
    sid = String((await $.session.id()) ?? 'main')
  } catch {
    // Without an id the band still works, as one shared board.
  }
  let F = flagsBySession.get(sid)
  if (!F) {
    F = { timer: null, isWarned: false, isTurnOver: false, agents: 0, bg: 0 }
    flagsBySession.set(sid, F)
  }
  return { sid, F }
}

// ---- Things that touch $ (top-level functions only) -------------------------
async function setUp($: any) {
  if (isSetUp) return
  isSetUp = true
  try {
    const saved = await $.store.get('history')
    if (saved && typeof saved === 'object') history = saved as History
  } catch {
    history = {}
  }
  await startPlayer($)
  try {
    await $.command.register({ name: 'gorev', description: 'Görev ayrıntısını aç / kapat' })
    await $.tool.register({
      name: 'gorev',
      isDeferred: false,
      description:
        'Görev panelindeki adım listesini günceller (uygulamanın kendi görev listesi yerine bunu kullan). ' +
        '{items:[{content,status}]} listeyi baştan kurar (status: pending | in_progress | completed); ' +
        '{advance:true} çalışan adımı bitirip sıradakini başlatır; {done:[1,3]} 1 tabanlı adımları bitirir; ' +
        '{start:2} 1 tabanlı adımı başlatır.',
      inputSchema: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                content: { type: 'string' },
                status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
                session: { type: 'string' },
              },
              required: ['content', 'status'],
            },
          },
          advance: { type: 'boolean' },
          done: { type: 'array', items: { type: 'number' } },
          start: { type: 'number' },
        },
      },
    })
  } catch {
    // Not bound to a session yet: set up again on the next call.
    isSetUp = false
  }
}

// A player that stays up for the session: it loads the three clips once and
// waits for a one-word file. Starting PowerShell per chime made each sound
// arrive about a second late; this one answers within a blink.
async function startPlayer($: any) {
  if (isPlayerUp) return
  isPlayerUp = true
  try {
    const root = String($.plugin.root).replace(/\//g, '\\').replace(/'/g, "''")
    const script =
      `$ErrorActionPreference='SilentlyContinue';$root='${root}';$p=@{};` +
      `foreach($k in 'step','all','stall'){$s=New-Object System.Media.SoundPlayer ($root+'\\sounds\\'+$k+'.wav');$s.Load();$p[$k]=$s};` +
      `$t=$root+'\\sounds\\play.txt';` +
      `while($true){if(Test-Path $t){$k=(Get-Content $t -Raw).Trim();Remove-Item $t -Force;if($p.ContainsKey($k)){$p[$k].Play()}};Start-Sleep -Milliseconds 40}`
    void (async () => {
      try {
        for await (const piece of $.process.spawn({
          argv: ['powershell.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        })) {
          void piece
        }
      } catch {
        // No PowerShell: chimes fall back to the one-shot route.
      }
      isPlayerUp = false
    })()
  } catch {
    isPlayerUp = false
  }
}

// A short chime from the mod's own sounds: through the standing player when it
// is up, else the clip player, else a one-shot Windows sound player.
async function chime($: any, kind: 'step' | 'all' | 'stall') {
  try {
    if (await read($, isMuted)) return
  } catch {
    return
  }
  if (isPlayerUp) {
    try {
      await $.fs.write(`${$.plugin.root}/sounds/play.txt`, kind)
      return
    } catch {
      // The trigger could not be written: fall through to the other routes.
    }
  }
  const file = `sounds/${kind}.wav`
  try {
    void $.audio.play({ asset: file }).catch(() => {})
  } catch {
    // No player: the next route may still sound.
  }
  try {
    // Windows' light sound player (no heavy library to load, so it starts at
    // once); the process stays up for the clip.
    const path = `${$.plugin.root}/${file}`.replace(/\//g, '\\')
    void $.process
      .run(
        [
          'powershell.exe',
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          `(New-Object System.Media.SoundPlayer '${path.replace(/'/g, "''")}').PlaySync()`,
        ],
        { timeoutMs: 8000 },
      )
      .catch(() => {})
  } catch {
    // Not Windows, or no permission: silence is fine.
  }
}

async function learn($: any, steps: Step[]) {
  for (const s of steps) {
    const ms = took(s)
    if (ms < 1000) continue
    const key = keyOf(s.content)
    if (!key) continue
    const old = history[key]
    history[key] = old
      ? { avg: Math.round(old.avg * 0.6 + ms * 0.4), n: old.n + 1 }
      : { avg: ms, n: 1 }
  }
  try {
    await $.store.set('history', history)
  } catch {
    // Learning is a bonus: the panel works without it.
  }
}

async function begin($: any) {
  const { sid, F } = await mine($)
  const BD = atom({ plugin: 'gorev-paneli', key: 'board' } as const, EMPTY, { shape: 'board-5' })
  const now = await $.clock.now()
  F.isWarned = false
  F.isTurnOver = false
  F.bg = 0
  // A message sent while a list is still running must not wipe it: only a
  // finished list (or none) is cleared for the new task.
  await update($, BD, (b: Board) => {
    const isUnfinished = b.steps.some(s => s.status !== 'completed')
    return {
      ...b,
      steps: isUnfinished ? b.steps : [],
      activity: b.isWorking ? b.activity : [],
      turnStartedAt: b.isWorking && b.turnStartedAt ? b.turnStartedAt : now,
      turnSeconds: null,
      endReason: null,
      lastEventAt: now,
      isWorking: true,
      now,
    }
  })
  stop(F)
  // Once a second: times tick and a quiet stretch is noticed even when no
  // event arrives.
  F.timer = $.clock.every(1000, async () => {
    if (F.isTurnOver) return
    const t = await $.clock.now()
    const b = await read($, BD)
    if (!b.isWorking || F.isTurnOver) return
    // A limit or an API error can end a turn without `turn.complete`: after a
    // long silence with no tool running, the band stops instead of spinning.
    const isEmpty = b.steps.length === 0 && b.activity.length === 0
    if (
      t - (b.lastEventAt ?? t) > (isEmpty ? EMPTY_MS : HARD_MS) &&
      !b.activity.some(x => !x.endedAt)
    ) {
      F.isTurnOver = true
      stop(F)
      await update($, BD, (x: Board) => ({
        ...x,
        isWorking: false,
        now: t,
        turnSeconds: x.turnStartedAt ? Math.round(((x.lastEventAt ?? t) - x.turnStartedAt) / 1000) : null,
        activity: x.activity.map(y => (y.endedAt ? y : { ...y, endedAt: t })),
      }))
      return
    }
    if (b.isWorking && !F.isWarned && t - (b.lastEventAt ?? t) > ALARM_MS) {
      F.isWarned = true
      $.ui.toast(`Görev paneli: ${fmt(t - (b.lastEventAt ?? t))}'dir hareket yok, takılmış olabilir.`, {
        timeoutMs: 10000,
      })
      await chime($, 'stall')
    }
    if (F.isTurnOver) return
    await update($, BD, (x: Board) => (x.isWorking && !F.isTurnOver ? { ...x, now: t } : x))
  })
}

// The app's rule: when every earlier step is done and only the last is still
// running, a cleanly ended turn finished it too. Other steps stay as they are.
function closeLast(steps: Step[], now: number): Step[] {
  const last = steps.length - 1
  const ok = steps.every((x, i) => (i === last ? x.status === 'in_progress' && x.session === undefined : x.status === 'completed'))
  if (last < 0 || !ok) return steps
  return steps.map((x, i) => (i === last ? { ...x, status: 'completed' as const, doneAt: x.doneAt ?? now } : x))
}

// The turn is over, however it ended: stop the clock and let the band rest.
async function endTurn($: any, reason: string | null, isClean = false) {
  const { sid, F } = await mine($)
  const mayClose = isClean && F.agents === 0
  const BD = atom({ plugin: 'gorev-paneli', key: 'board' } as const, EMPTY, { shape: 'board-5' })
  F.isTurnOver = true
  stop(F)
  const now = await $.clock.now()
  await update($, BD, (b: Board) => ({
    ...b,
    isWorking: false,
    endReason: reason,
    now,
    turnSeconds: b.turnStartedAt ? Math.round((now - b.turnStartedAt) / 1000) : null,
    activity: b.activity.map(a => (a.endedAt ? a : { ...a, endedAt: now })),
    // A turn that ended cleanly finished its work: the model often forgets to
    // tick the last steps, and the band must not read "stopped" for that.
    steps: mayClose ? closeLast(b.steps, now) : b.steps,
  }))
}

// Which events really arrive is written to events.log (the last 80), so a
// band that will not stop can be explained from what the app sent.
const trail: string[] = []
async function trace($: any, name: string, extra = '') {
  try {
    const at = new Date(await $.clock.now()).toISOString().slice(11, 19)
    trail.push(`${at} ${name}${extra ? ' ' + extra : ''}`)
    if (trail.length > 80) trail.shift()
    await $.fs.write(`${$.plugin.root}/events.log`, trail.join('\n') + '\n')
  } catch {
    // Diagnostics only.
  }
}

const FAILURE: Record<string, string> = {
  rate_limit: 'Limit doldu',
  billing_error: 'Ödeme sorunu',
  overloaded: 'Sunucu yoğun',
  server_error: 'Sunucu hatası',
  authentication_failed: 'Oturum hatası',
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await setUp($)
    return next(e)
  })

  // The model is told once per session to keep its task list here, so the
  // panel opens by itself without the person asking for it.
  on('prompt.compose', async ($, e, next) => {
    const r = await next(e)
    return {
      sections: [
        ...r.sections,
        {
          id: 'gorev-paneli:kullanim',
          scope: 'session',
          text:
            'Görev paneli: çok adımlı iş için görev listesini uygulamanın update_plan aracına değil ' +
            '`mcp__gorev-paneli__gorev` aracına yaz (ilk çağrı: items; sonra advance/done/start). ' +
            'Bu araç yoksa update_plan kullan.',
        },
      ],
    }
  })

  // /gorev opens and closes the detail.
  on('command.run', { command: 'gorev' }, async $ => {
    await update($, isOpen, v => !v)
    return { text: 'Görev ayrıntısı değiştirildi.' }
  })

  on('prompt.submit', async ($, e, next) => {
    await trace($, 'prompt.submit')
    await setUp($)
    await begin($)
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    const input = e as unknown as Record<string, unknown>
    const tool = String(input.tool)
    const id = String(input.tool_use_id)
    const { sid, F } = await mine($)
  const BD = atom({ plugin: 'gorev-paneli', key: 'board' } as const, EMPTY, { shape: 'board-5' })
    const now = await $.clock.now()
    F.isWarned = false
    await setUp($)

    // The app's own rule: closing the turn with a wrap-up finishes the list.
    if (tool === 'mcp__ccd_turn__wrap_up' || tool === 'WrapUp') {
      const open = (await read($, BD)).steps
      if (open.length > 0 && open.some(x => x.status !== 'completed')) {
        const steps = open.map(x =>
          x.status === 'completed' ? x : { ...x, status: 'completed' as const, startedAt: x.startedAt ?? now, doneAt: now },
        )
        await update($, BD, (b: Board) => ({ ...b, now, lastEventAt: now, steps }))
        await chime($, 'all')
      }
      return next(e)
    }

    if (tool === OWN_TOOL || tool === PLAN_TOOL || tool === 'TodoWrite') {
      const before = (await read($, BD)).steps
      const steps =
        tool === 'TodoWrite'
          ? replace(before, (input.todos ?? []) as RawStep[], now)
          : plan(before, input, now)
      await update($, BD, (b: Board) => ({ ...b, now, lastEventAt: now, steps }))
      const finished = steps.filter(
        s =>
          s.status === 'completed' &&
          before.find(x => x.content === s.content)?.status !== 'completed',
      )
      if (finished.length > 0) {
        await learn($, finished)
        await chime($, steps.every(s => s.status === 'completed') ? 'all' : 'step')
      }
      if (tool !== OWN_TOOL) return next(e)
      const doneCount = steps.filter(s => s.status === 'completed').length
      const text = `Liste güncellendi: ${doneCount}/${steps.length} adım bitti.`
      return { result: text, text }
    }

    const item: Activity = {
      id,
      tool,
      label: describe(tool, input),
      startedAt: now,
      endedAt: null,
      isError: false,
    }
    await update($, BD, (b: Board) => ({
      ...b,
      now,
      lastEventAt: now,
      activity: [...b.activity, item].slice(-40),
    }))

    let isError = false
    try {
      return await next(e)
    } catch (err) {
      isError = true
      throw err
    } finally {
      const end = await $.clock.now()
      await update($, BD, (b: Board) => ({
        ...b,
        now: end,
        lastEventAt: end,
        activity: b.activity.map(a => (a.id === id ? { ...a, endedAt: end, isError } : a)),
      }))
    }
  })

  on('turn.complete', async ($, e, next) => {
    // A subagent's end is not the end of the main turn.
    if ((e as { agentId?: string }).agentId) {
      const { F } = await mine($)
      F.agents = Math.max(0, F.agents - 1)
      return next(e)
    }
    await trace($, 'turn.complete', String((e as { reason?: string }).reason ?? ''))
    await endTurn($, null, (e as { reason?: string }).reason !== 'aborted')
    return next(e)
  })

  // The classic Stop hook: the main turn is done. A second way to hear the
  // end, for when `turn.complete` does not reach this module.
  on('classic.Stop', async ($, e, next) => {
    const tasks = (e as unknown as { background_tasks?: unknown[] }).background_tasks
    const { F } = await mine($)
    F.bg = Array.isArray(tasks) ? tasks.length : 0
    await trace($, 'classic.Stop', `bg=${F.bg}`)
    await endTurn($, null)
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if ((e as { agentId?: string }).agentId) {
      const { F } = await mine($)
      F.agents += 1
    } else {
      await trace($, 'turn.start')
      await setUp($)
      const BD = atom({ plugin: 'gorev-paneli', key: 'board' } as const, EMPTY, { shape: 'board-5' })
      if (!(await read($, BD)).isWorking) await begin($)
    }
    return next(e)
  })

  // An API error (the limit among them) can end a turn without `turn.complete`.
  on('classic.StopFailure', async ($, e, next) => {
    const kind = String((e as { error?: string }).error ?? '')
    await trace($, 'classic.StopFailure', kind)
    await endTurn($, FAILURE[kind] ?? 'API hatası')
    return next(e)
  })

  // The limit itself: a window at 100% stops a working turn.
  on('session.measure', async ($, e, next) => {
    const full = (e.rateLimits ?? []).some(r => r.percentUsed >= 100)
    const { sid } = await mine($)
    const BD = atom({ plugin: 'gorev-paneli', key: 'board' } as const, EMPTY, { shape: 'board-5' })
    if (full && (await read($, BD)).isWorking) await endTurn($, 'Limit doldu')
    return next(e)
  })

  // The band above the prompt: drawn on the terminal and desktop surfaces.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const { sid, F } = await mine($)
    const BD = atom({ plugin: 'gorev-paneli', key: 'board' } as const, EMPTY, { shape: 'board-5' })
    const b = await read($, BD)
    const total = b.steps.length
    if (e.props.hasSurvey || (total === 0 && !b.isWorking)) {
      return next(e)
    }
    const detailOpen = await read($, isOpen)
    const muted = await read($, isMuted)
    const els = $.ui.resolve(e)
    const { Box, Button, Text } = els
    // Only the desktop, mobile and editor surfaces draw vector art.
    const Svg = (els as unknown as { Svg?: typeof els.Box }).Svg as unknown as
      | ((p: {
          source: string
          alt: string
          width: number
          height: number
          isInteractive: boolean
        }) => null)
      | undefined

    const now = b.now || b.turnStartedAt || 0
    const done = b.steps.filter(s => s.status === 'completed').length
    const isAllDone = total > 0 && done === total
    const cols = Math.max(30, e.props.bodyColumns)
    const pxW = Math.min(TW, Math.round(cols * 7.5))

    // Health: a running tool, a quiet stretch, or all well.
    const running = [...b.activity].reverse().find(a => !a.endedAt)
    const quiet = b.isWorking ? now - (b.lastEventAt ?? now) : 0
    const isAlarm = !running && quiet > ALARM_MS
    const isQuiet = !running && quiet > STALL_MS
    // The turn ended (or was stopped) with steps left: nothing moves.
    const isBg = !b.isWorking && F.bg > 0
    const isPaused = !b.isWorking && total > 0 && !isAllDone && !isBg
    const health: Health = isPaused ? 'paused' : isAlarm ? 'alarm' : isQuiet ? 'quiet' : 'ok'

    const current = b.steps.find(s => s.status === 'in_progress')
    const lastDone = [...b.steps].reverse().find(s => s.status === 'completed')
    const title = isAllDone
      ? `Hepsi tamam · ${total} adım · ${b.activity.filter(a => a.isError).length} hata`
      : (current?.content ?? (b.isWorking ? 'Çalışıyor' : (b.endReason ?? lastDone?.content ?? 'Beklemede')))
    const elapsed = b.isWorking
      ? fmt(now - (b.turnStartedAt ?? now))
      : b.turnSeconds !== null
        ? fmt(b.turnSeconds * 1000)
        : ''
    const stepTime = current?.startedAt ? fmt(now - current.startedAt) : ''
    const left = b.isWorking ? remaining(b.steps, now) : null

    // The line that talks.
    const say = isBg
      ? 'Arka planda'
      : isPaused
      ? (b.endReason ?? 'Durdu')
      : isAlarm
      ? 'Takıldı mı?'
      : isQuiet
        ? 'Sessiz…'
        : isAllDone
          ? 'Bitti'
          : done > 0 && done * 2 >= total && total - done > 1
            ? 'Yarıya geldik'
            : total - done === 1 && total > 1
              ? 'Son düzlük'
              : 'Devam ediyor'
    const sayColor = isBg ? B : isPaused ? PAUSE : isAlarm ? R : isAllDone ? G : B
    const details = isBg
      ? `${F.bg} arka plan görevi sürüyor · ${done}/${total}`
      : isPaused
      ? `${done}/${total} · ${elapsed} · ilerlemek için yeni mesaj yaz`
      : isAlarm || isQuiet
      ? `${fmt(quiet)}'dir hareket yok${running ? '' : b.activity.length ? ` · son: ${short(b.activity[b.activity.length - 1]?.label ?? '', 40)}` : ''}`
      : isAllDone
        ? `${elapsed}`
        : `${done}/${total} · ${elapsed}${left !== null && left > 0 ? ` · ≈${fmt(left)}` : ''}`

    // The step that just finished bounces once (and chimes, see tool.call).
    const freshStep = [...b.steps]
      .filter(s => s.status === 'completed' && s.doneAt && now - s.doneAt < FRESH_MS)
      .sort((x, y) => (y.doneAt ?? 0) - (x.doneAt ?? 0))[0]
    const freshIdx = freshStep ? b.steps.indexOf(freshStep) : -1

    // `h` is JSX's factory: never name a parameter or variable `h`.
    const art = (source: string, alt: string, wide: number, tall: number) =>
      Svg ? <Svg source={source} alt={alt} width={wide} height={tall} isInteractive /> : null

    const headKind = isAllDone ? 'done' : isPaused ? 'paused' : isAlarm ? 'alarm' : 'run'
    const head = Svg ? (
      art(headIcon(headKind), 'Durum', 18, 18)
    ) : (
      <Text color={sayColor}>{isAllDone ? '✓' : '●'}</Text>
    )

    // Without vector art the timeline is a row of marks.
    const timelineArt = Svg ? (
      art(timeline(b.steps, health, isAllDone ? -1 : freshIdx, isAllDone), `Görev ilerlemesi: ${done}/${total} adım bitti`, pxW, Math.round((pxW * TH) / TW))
    ) : (
      <Text>
        {b.steps.map((s, i) => (
          <Text
            key={`m${i}`}
            color={s.status === 'completed' ? G : s.status === 'in_progress' ? (isAlarm ? R : B) : undefined}
            dimColor={s.status === 'pending'}
          >
            {s.status === 'completed' ? '■' : s.status === 'in_progress' ? '▶' : '□'}{' '}
          </Text>
        ))}
      </Text>
    )

    return (
      <Box flexDirection="column" gap={1}>
        <Box justifyContent="space-between" gap={2}>
          <Box gap={1}>
            {head}
            <Text bold wrap="truncate-end" color={isAllDone ? undefined : '#ffffff'}>
              {title}
            </Text>
          </Box>
          <Text color={isAllDone ? G : isPaused ? PAUSE : isAlarm ? R : B} bold>
            {isAllDone ? elapsed : isPaused ? '' : stepTime}
          </Text>
        </Box>

        {total > 0 && timelineArt}

        {/* Narrow: the controls drop under the text instead of being pushed out. */}
        <Box flexWrap="wrap" columnGap={2}>
          <Box flexShrink={1} minWidth={28}>
            <Text wrap="truncate-end">
              <Text color={sayColor} bold>
                {say}{'  '}
              </Text>
              <Text dimColor>{details}</Text>
            </Text>
          </Box>
          <Box flexGrow={1} flexShrink={0} justifyContent="flex-end" gap={1}>
            {Svg && b.isWorking ? art(heartbeat(health, b.isWorking), 'Canlılık çizgisi', 84, 20) : null}
            <Button
              key="mute"
              label={muted ? 'Ses kapalı' : 'Ses'}
              variant="secondary"
              onPress={() => update($, isMuted, v => !v)}
            />
            {total > 0 && (
              <Button
                key="open"
                label={detailOpen ? 'Kapat' : 'Ayrıntı'}
                variant="primary"
                onPress={() => update($, isOpen, v => !v)}
              />
            )}
          </Box>
        </Box>

        {detailOpen && total > 0 && (
          <Box flexDirection="column">
            {b.steps.map((s, i) => {
              const est = estimate(s, b.steps)
              const label =
                s.status === 'completed'
                  ? took(s) > 0
                    ? fmt(took(s))
                    : ''
                  : s.status === 'in_progress' && s.startedAt
                    ? `${fmt(now - s.startedAt)}${est ? ` / ≈${fmt(est)}` : ''}`
                    : est
                      ? `≈${fmt(est)}`
                      : ''
              return (
                <Box key={`r${i}`} justifyContent="space-between" gap={2}>
                  <Box gap={1}>
                    {Svg ? art(rowIcon(iconOf(s.content), s.status, i + 1), `Adım ${i + 1}`, 22, 22) : null}
                    <Text
                      wrap="truncate-end"
                      bold={s.status === 'in_progress'}
                      color={s.status === 'in_progress' ? '#ffffff' : undefined}
                      dimColor={s.status !== 'in_progress'}
                    >
                      {s.content}
                    </Text>
                  </Box>
                  <Text color={s.status === 'completed' ? G : s.status === 'in_progress' ? B : undefined} dimColor={s.status === 'pending'}>
                    {label}
                  </Text>
                </Box>
              )
            })}
            {b.activity.length > 0 && (
              <Box flexDirection="column">
                <Text dimColor> </Text>
                {b.activity.slice(-3).reverse().map((a, i) => (
                  <Text key={`a${a.id}`} wrap="truncate-end" dimColor={!!a.endedAt}>
                    <Text color={a.endedAt ? (a.isError ? R : G) : B}>● </Text>
                    {i === 0 && !a.endedAt ? 'şimdi  ' : a.endedAt ? `${fmt(now - a.endedAt)}  ` : ''}
                    {a.label}
                  </Text>
                ))}
              </Box>
            )}
          </Box>
        )}
      </Box>
    )
  })
}

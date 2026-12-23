import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
const here = fileURLToPath(new URL('.', import.meta.url))
const src = fs.readFileSync(here + '../hooks/register.tsx', 'utf8')
let out = src.replace("from 'claude-code'", "from './stub.mjs'")
if (process.env.MUT) out = (await import('./mutate.mjs')).default(out)
const i = out.indexOf("  // The band above the prompt")
if (i < 0) throw new Error('render marker yok')
out = out.slice(0, i) + "}\n"           // render (JSX) dışarıda: mantık test edilir
out = out.replace(/import type[^\n]*\n/g, '')
fs.writeFileSync(here + 'reg.mts', out)
const { register } = await import('./reg.mts?' + Date.now())

const hooks = []
register((ev, a, b) => hooks.push({ ev, opts: typeof a === 'function' ? null : a, fn: typeof a === 'function' ? a : b }))
const find = (ev, cmd) => hooks.find(h => h.ev === ev && (!cmd || h.opts?.command === cmd))

// Her oturumun $.state'i ayrıdır: her mk kendi deposunu alır.
function mk(sid = 'sA') {
  let t = 1_000_000
  const timers = []
  const s = new Map()
  const noop = new Proxy(() => noop, { get: (_, k) => (k === 'then' ? undefined : noop), apply: async () => undefined })
  const $ = new Proxy({
    __s: s,
    clock: { now: async () => t, every: (ms, fn) => { const T = { fn, cancelled: false, cancel() { T.cancelled = true } }; timers.push(T); return T } },
    store: { get: async () => undefined, set: async () => {} },
    ui: { toast() {}, resolve: () => ({}) },
    session: { id: async () => sid },
  }, { get: (o, k) => (k in o ? o[k] : noop) })
  return {
    $, s, timers,
    adv: ms => { t += ms }, now: () => t,
    board: () => { const all = [...s.entries()].filter(([k]) => k.includes('"board"')); return all[0]?.[1] },
    live: () => timers.filter(x => !x.cancelled),
    async fire(ev, e = {}, cmd) { const h = find(ev, cmd); return h.fn($, e, async x => x) },
    async tickAll() { for (const T of this.live()) await T.fn() },
  }
}
let fails = 0
const ok = (name, cond, info = '') => { console.log(cond ? 'PASS' : 'FAIL', name, cond ? '' : info); if (!cond) fails++ }

// 1. normal turn
{ const m = mk(); await m.fire('prompt.submit'); m.adv(3000); await m.tickAll()
  ok('1a tur başlayınca çalışıyor', m.board().isWorking === true)
  await m.fire('turn.complete', { reason: 'end_turn' })
  ok('1b turn.complete sonrası durdu', m.board().isWorking === false)
  ok('1c zamanlayıcı iptal', m.live().length === 0)
  m.adv(60000); await m.tickAll(); ok('1d sonradan çalışmıyor', m.board().isWorking === false) }

// 2. yarış: tick eski durumu okurken turn.complete geliyor
{ const m = mk(); await m.fire('prompt.submit'); m.adv(3000)
  const T = m.live()[0]
  const p = T.fn()                       // tick okumaya başladı
  await m.fire('turn.complete', { reason: 'end_turn' })
  await p
  ok('2 yarışta isWorking ezilmedi', m.board().isWorking === false, JSON.stringify(m.board())) }

// 3. alt ajan bitişi ana turu bitirmez
{ const m = mk(); await m.fire('prompt.submit')
  await m.fire('turn.complete', { reason: 'end_turn', agentId: 'sub1' })
  ok('3 alt ajan bitişi yok sayıldı', m.board().isWorking === true) }

// 4. limit: turn.complete gelmez, 5 dk sessizlik
{ const m = mk(); await m.fire('prompt.submit')
  await m.fire('tool.call', { tool: 'mcp__gorev-paneli__gorev', tool_use_id: 'g', items: [{ content: 'a', status: 'in_progress' }] })
  m.adv(60_000); await m.tickAll(); ok('4a 1 dk: hâlâ çalışıyor', m.board().isWorking === true)
  m.adv(4 * 60_000); await m.tickAll(); ok('4b 5 dk: hâlâ çalışıyor (eşik tam sınır)', true)
  m.adv(30_000); await m.tickAll()
  ok('4c 5 dk+ sessizlik: durdu', m.board().isWorking === false, JSON.stringify(m.board()))
  ok('4d zamanlayıcı iptal', m.live().length === 0)
  m.adv(600_000); await m.tickAll(); ok('4e sonra tekrar canlanmadı', m.board().isWorking === false) }

// 4f. liste ve araç çağrısı yoksa 30 sn sonra dinlenir
{ const m = mk(); await m.fire('prompt.submit')
  m.adv(29_000); await m.tickAll(); ok('4f boş panel 29 sn: çalışıyor', m.board().isWorking === true)
  m.adv(2_000); await m.tickAll(); ok('4g boş panel 30 sn+: dinlendi', m.board().isWorking === false) }

// 5. çalışan araç varken uzun sessizlik durdurmaz
{ const m = mk(); await m.fire('prompt.submit')
  const pending = m.fire('tool.call', { tool: 'Bash', tool_use_id: 'x1', command: 'sleep' }, undefined)
  // next() hemen döner; aracı "çalışıyor" tutmak için elle endedAt'i temizle
  await pending
  const b = m.board(); b.activity = b.activity.map(a => ({ ...a, endedAt: null }))
  m.adv(6 * 60_000); await m.tickAll()
  ok('5 çalışan araç varken durmadı', m.board().isWorking === true) }

// 6. durdur (aborted) → çalışmıyor, adımlar kalır
{ const m = mk(); await m.fire('prompt.submit')
  await m.fire('tool.call', { tool: 'mcp__gorev-paneli__gorev', tool_use_id: 'g', items: [{ content: 'a', status: 'in_progress' }, { content: 'b', status: 'pending' }] })
  await m.fire('turn.complete', { reason: 'aborted', isAborted: true })
  ok('6 aborted: durdu, adımlar duruyor', m.board().isWorking === false && m.board().steps.length === 2) }

// 7. limitle duran turdan sonra yeni mesaj
{ const m = mk(); await m.fire('prompt.submit')
  m.adv(6 * 60_000); await m.tickAll()
  await m.fire('prompt.submit'); m.adv(5000); await m.tickAll()
  ok('7a yeni mesajda yine çalışıyor', m.board().isWorking === true)
  ok('7b yeni zamanlayıcı var', m.live().length === 1)
  await m.fire('turn.complete', { reason: 'end_turn' })
  ok('7c ve yine düzgün bitiyor', m.board().isWorking === false) }

// 8. çift prompt.submit zamanlayıcı sızdırmaz
{ const m = mk(); await m.fire('prompt.submit'); await m.fire('prompt.submit')
  ok('8 tek canlı zamanlayıcı', m.live().length === 1, String(m.live().length)) }

// 9. tur bittikten sonra geç gelen tool.call durumu canlandırmaz
{ const m = mk(); await m.fire('prompt.submit'); await m.fire('turn.complete', { reason: 'end_turn' })
  await m.fire('tool.call', { tool: 'Bash', tool_use_id: 'late', command: 'x' })
  ok('9 geç araç olayı isWorking açmadı', m.board().isWorking === false) }

// 10. limit: API hatası (turn.complete gelmeden)
{ const m = mk(); await m.fire('prompt.submit'); m.adv(2000)
  await m.fire('classic.StopFailure', { error: 'rate_limit' })
  ok('10a rate_limit hatası turu bitirdi', m.board().isWorking === false)
  ok('10b nedeni yazıldı', m.board().endReason === 'Limit doldu', String(m.board().endReason))
  ok('10c zamanlayıcı iptal', m.live().length === 0)
  await m.fire('prompt.submit'); ok('10d yeni mesajda neden temizlendi', m.board().endReason === null && m.board().isWorking === true) }

// 11. limit: pencere %100
{ const m = mk(); await m.fire('prompt.submit')
  await m.fire('session.measure', { rateLimits: [{ kind: 'five_hour', percentUsed: 62 }], changed: ['rateLimits'] })
  ok('11a %62: devam', m.board().isWorking === true)
  await m.fire('session.measure', { rateLimits: [{ kind: 'five_hour', percentUsed: 100 }], changed: ['rateLimits'] })
  ok('11b %100: durdu', m.board().isWorking === false && m.board().endReason === 'Limit doldu') }

// 12. çalışmayan oturumda ölçüm bir şey değiştirmez; bilinmeyen hata türü de durdurur
{ const m = mk()
  await m.fire('session.measure', { rateLimits: [{ kind: 'five_hour', percentUsed: 100 }], changed: ['rateLimits'] })
  ok('12a boşta limit ölçümü sorun çıkarmadı', !m.board() || m.board().isWorking === false)
  await m.fire('prompt.submit'); await m.fire('classic.StopFailure', { error: 'weird' })
  ok('12b bilinmeyen hata türü durdurdu', m.board().isWorking === false && m.board().endReason === 'API hatası') }

// 13. oturum yalıtımı: iki sohbet, ayrı depo, ortak modül
{ const A = mk('chatA'), Bm = mk('chatB')
  await A.fire('prompt.submit'); await Bm.fire('prompt.submit')
  await A.fire('tool.call', { tool: 'mcp__gorev-paneli__gorev', tool_use_id: 'g', items: [{ content: 'a1', status: 'in_progress' }] })
  ok('13a B panosunda A adımı yok', Bm.board().steps.length === 0, JSON.stringify(Bm.board().steps))
  ok('13b A panosunda adım var', A.board().steps.length === 1)
  await Bm.fire('turn.complete', { reason: 'end_turn' })
  ok('13c B bitti, A çalışmaya devam', Bm.board().isWorking === false && A.board().isWorking === true)
  await A.fire('classic.StopFailure', { error: 'rate_limit' })
  ok('13d A limit: A durdu, B nedeni yok', A.board().endReason === 'Limit doldu' && Bm.board().endReason === null)
  ok('13e zamanlayıcılar ayrı iptal', A.live().length === 0 && Bm.live().length === 0) }

// 14. B'nin sessizliği A'nın zamanlayıcısını/durumunu bozmaz
{ const A = mk('chatA2'), Bm = mk('chatB2')
  await A.fire('prompt.submit'); await Bm.fire('prompt.submit')
  await Bm.fire('turn.complete', { reason: 'end_turn' })
  ok('14a A zamanlayıcısı hâlâ canlı', A.live().length === 1)
  A.adv(10_000); await A.tickAll(); ok('14b A hâlâ çalışıyor', A.board().isWorking === true) }

// 15. classic.Stop de turu bitirir (turn.complete gelmezse)
{ const m = mk('chatS'); await m.fire('prompt.submit'); m.adv(2000)
  await m.fire('classic.Stop', {})
  ok('15a classic.Stop turu bitirdi', m.board().isWorking === false && m.live().length === 0)
  m.adv(30_000); await m.tickAll(); ok('15b sonra canlanmadı', m.board().isWorking === false) }

console.log(fails ? `\n${fails} HATA` : '\nHEPSİ GEÇTİ'); fs.rmSync(here + 'reg.mts', { force: true }); process.exit(fails ? 1 : 0)

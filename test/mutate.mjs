// Düzeltmeleri geri alır: test kırmızı çıkmalı.
// Bir desen koda artık uymuyorsa hata verir: test sessizce eskimesin.
export default src => {
  let out = src
  const undo = (pattern, by) => {
    const next = out.replace(pattern, by)
    if (next === out) throw new Error('mutate: desen koda uymuyor: ' + pattern)
    out = next
  }
  // yarış: tur bittikten sonra tick durumu geri yazar
  undo('(x.isWorking && !F.isTurnOver ? { ...x, now: t } : x)', '({ ...x, now: t })')
  undo(/ *if \(F\.isTurnOver\) return\r?\n/g, '')
  undo('if (!b.isWorking || F.isTurnOver) return', '')
  // sessizlikte durma yok
  undo(/ *if \(\s*t - \(b\.lastEventAt \?\? t\) > \(isEmpty[\s\S]*?\r?\n      return\r?\n    }\r?\n/, '')
  // alt ajan bitişi ana turu da bitirir
  undo(/if \(\(e as \{ agentId\?: string \}\)\.agentId\) \{(?=\s*const \{ F \} = await mine\(\$\)\s*F\.agents = Math\.max)/, 'if (false) {')
  return out
}

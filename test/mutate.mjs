// Düzeltmeleri geri alır: test kırmızı çıkmalı.
export default out => {
  out = out.replace("(x.isWorking && !F.isTurnOver ? { ...x, now: t } : x)", "({ ...x, now: t })")
  out = out.split("    if (F.isTurnOver) return\n").join('').replace("if (!b.isWorking || F.isTurnOver) return", "")
  out = out.replace(/if \(t - \(b\.lastEventAt \?\? t\) > HARD_MS[\s\S]*?      return\n    }\n/, '')
  out = out.replace("if ((e as { agentId?: string }).agentId) return next(e)", "")
  // oturum yalıtımı: tüm sohbetler tek pano
  if (process.env.MUT === 'iso') out = out.replace("atom({ plugin: 'gorev-paneli', key: 'board', id: sid } as const", "atom({ plugin: 'gorev-paneli', key: 'board', id: 'x' } as const")
  return out
}

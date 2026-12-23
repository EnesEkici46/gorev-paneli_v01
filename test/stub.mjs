// claude-code stub: non-atomic read/update (awaits between read and write) to expose races.
const tick = () => new Promise(r => setTimeout(r, 0))
export const atom = (key, def) => ({ key: JSON.stringify(key), def })
export async function read($, a) { await tick(); return $.__s.has(a.key) ? $.__s.get(a.key) : a.def }
export async function update($, a, fn) {
  const cur = await read($, a)
  await tick()
  $.__s.set(a.key, typeof fn === 'function' ? fn(cur) : fn)
}

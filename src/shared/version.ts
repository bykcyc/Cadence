/** True when the dotted version `have` is >= `need`. Compares numeric parts left to right; a
 *  missing part counts as 0, so "7.4" >= "7.4.0". A pre-release or dev build ("7.4.2rc1",
 *  "7.4.2.dev0", "7.4.2-beta") sorts below the release with the same numbers, as in PEP 440;
 *  post-releases ("7.4.2.post1") and local labels ("7.4.2+cu12") do not. */
export function versionAtLeast(have: string, need: string): boolean {
  const parse = (v: string): { nums: number[]; pre: boolean } => {
    const core = v.trim().split('+')[0]
    return {
      nums: core.split('.').map((p) => parseInt(p, 10) || 0),
      pre: /[a-z-]/i.test(core.replace(/\.?post\d*/gi, ''))
    }
  }
  const a = parse(have)
  const b = parse(need)
  for (let i = 0; i < Math.max(a.nums.length, b.nums.length); i++) {
    const d = (a.nums[i] ?? 0) - (b.nums[i] ?? 0)
    if (d !== 0) return d > 0
  }
  return !a.pre || b.pre
}

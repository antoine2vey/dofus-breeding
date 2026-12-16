// Maximum-weight bipartite matching (Hungarian algorithm, O(n³)). Pure.
//
// Rows and columns are the two sides (males, females); `edges` the allowed pairs with a positive
// weight. Returns row → column for the pairs of the set with the highest total weight; a row left
// unmatched (or matched only to a missing edge) is absent from the map.

export function maxWeightMatching(
  rows: number,
  cols: number,
  edges: ReadonlyArray<{ readonly i: number; readonly j: number; readonly w: number }>
): Map<number, number> {
  const out = new Map<number, number>()
  const n = Math.max(rows, cols)
  if (n === 0 || edges.length === 0) return out
  const w: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0))
  let top = 0
  for (const e of edges)
    if (e.w > 0) {
      w[e.i][e.j] = Math.max(w[e.i][e.j], e.w)
      top = Math.max(top, e.w)
    }
  // Minimise top − weight: a missing pair costs `top` (as much as a zero-weight pair).
  const cost = (i: number, j: number) => top - w[i][j]
  const INF = Number.POSITIVE_INFINITY
  const u = new Array<number>(n + 1).fill(0)
  const v = new Array<number>(n + 1).fill(0)
  const p = new Array<number>(n + 1).fill(0)
  const way = new Array<number>(n + 1).fill(0)
  for (let i = 1; i <= n; i++) {
    p[0] = i
    let j0 = 0
    const minv = new Array<number>(n + 1).fill(INF)
    const used = new Array<boolean>(n + 1).fill(false)
    do {
      used[j0] = true
      const i0 = p[j0]
      let delta = INF
      let j1 = 0
      for (let j = 1; j <= n; j++) {
        if (used[j]) continue
        const cur = cost(i0 - 1, j - 1) - u[i0] - v[j]
        if (cur < minv[j]) {
          minv[j] = cur
          way[j] = j0
        }
        if (minv[j] < delta) {
          delta = minv[j]
          j1 = j
        }
      }
      for (let j = 0; j <= n; j++) {
        if (used[j]) {
          u[p[j]] += delta
          v[j] -= delta
        } else minv[j] -= delta
      }
      j0 = j1
    } while (p[j0] !== 0)
    do {
      const j1 = way[j0]
      p[j0] = p[j1]
      j0 = j1
    } while (j0)
  }
  for (let j = 1; j <= n; j++) {
    const i = p[j] - 1
    if (i >= 0 && i < rows && j - 1 < cols && w[i][j - 1] > 0) out.set(i, j - 1)
  }
  return out
}

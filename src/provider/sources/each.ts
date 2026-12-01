/**
 * One concurrent map, in the items' order: `work` over each item, at most `limit` at once. Sources that read one
 * provider item per event use it, so a feed of thirty messages does not open thirty connections at once and still
 * answers in array order.
 */
export async function each<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await work(items[index]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

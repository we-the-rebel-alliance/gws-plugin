/** The stored text form of manifest/generated.json. */
export function manifestText(full) {
  return `${JSON.stringify(full, null, 2)}\n`
}

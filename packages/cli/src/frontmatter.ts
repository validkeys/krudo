// ---------------------------------------------------------------------------
// The frontmatter of a file with a body under it
// ---------------------------------------------------------------------------

/**
 * The frontmatter of a skill file or an agent file, and what follows it;
 * undefined when the file has no closed frontmatter block.
 *
 * designstore.ts keeps a splitter of its own: it parses the YAML of files
 * krudo wrote, and does not trim the body.
 */
export const frontmatterOf = (text: string): { readonly fields: string; readonly body: string } | undefined => {
  // The block opens the file with a line that is only `---`, and closes with a line that is only `---` or `...`.
  const open = /^---[^\S\n]*\r?\n/.exec(text)
  if (open === null) return undefined
  const rest = text.slice(open[0].length)
  const close = /^(?:---|\.\.\.)[^\S\n]*$/m.exec(rest)
  if (close === null) return undefined
  return { fields: rest.slice(0, close.index), body: rest.slice(close.index + close[0].length).trim() }
}

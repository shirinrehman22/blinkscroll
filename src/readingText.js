// Gutenberg's plain-text chapter has explicit blank-line paragraph breaks.
// Join only hard-wrapped lines within a paragraph; keep the chapter cue on two lines.
export function parseReadingText(source) {
  const text = source.replace(/\r\n?/g, "\n").trim();
  if (!text) return [];

  return text.split(/\n\s*\n/).map((block) => {
    const paragraph = block.trim();
    return /^CHAPTER [IVX]+\.\n/.test(paragraph) ? paragraph : paragraph.replace(/\n/g, " ");
  });
}

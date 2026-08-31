export const DEFAULT_TELEGRAM_TEXT_LIMIT = 3_900;

/**
 * Splits plain text on grapheme boundaries when possible, never splits a surrogate pair, and
 * stays below a conservative UTF-16 length limit.
 */
export function chunkPlainText(
  text: string,
  maximumLength = DEFAULT_TELEGRAM_TEXT_LIMIT,
): string[] {
  if (!Number.isSafeInteger(maximumLength) || maximumLength <= 0) {
    throw new RangeError("maximumLength must be a positive safe integer");
  }
  if (text.length === 0) return [];

  const chunks: string[] = [];
  let current = "";
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

  for (const { segment } of segmenter.segment(text)) {
    if (segment.length > maximumLength) {
      if (current.length > 0) {
        chunks.push(current);
        current = "";
      }
      const scalarChunks = splitOversizedGrapheme(segment, maximumLength);
      chunks.push(...scalarChunks.slice(0, -1));
      current = scalarChunks.at(-1) ?? "";
      continue;
    }

    if (current.length + segment.length > maximumLength) {
      chunks.push(current);
      current = segment;
    } else {
      current += segment;
    }
  }

  if (current.length > 0) chunks.push(current);
  return chunks;
}

function splitOversizedGrapheme(grapheme: string, maximumLength: number): string[] {
  const chunks: string[] = [];
  let current = "";

  for (const scalar of grapheme) {
    if (scalar.length > maximumLength) {
      throw new RangeError("maximumLength is too small to contain a Unicode scalar value");
    }
    if (current.length + scalar.length > maximumLength) {
      chunks.push(current);
      current = scalar;
    } else {
      current += scalar;
    }
  }

  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * The filename as the generated sentence of a reference node writes it (#9054).
 *
 * The sentence `Stored file **<filename>** (<mime>, <n> bytes).` is followed by a blank line and the platform's own
 * `Asset URN: ...` line. A filename that holds a line break could end the sentence and start a line that reads as that line,
 * naming another asset. So every control or line-breaking character of the name is written as a single space, in the sentence
 * only: C0 (U+0000 to U+001F), DEL (U+007F), C1 (U+0080 to U+009F), LINE SEPARATOR (U+2028) and PARAGRAPH SEPARATOR (U+2029).
 *
 * Nothing else changes, and nothing is refused: `data.asset.filename`, the stored `Asset.filename` and the default node name keep
 * the exact name, and the pointer to the asset stays `data.asset` (cor:dmo:060:10). Both sentence builders call this one
 * function: `createAssetReferenceNode` and `amalit_store_file`.
 */
const LINE_BREAKING_OR_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

export function sentenceFilename(filename: string): string {
  return filename.replace(LINE_BREAKING_OR_CONTROL, ' ');
}

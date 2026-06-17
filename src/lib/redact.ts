// Strips magic-link tokens out of any string before it reaches the logs. A leaked
// /verify?token=… in application logs is a credential leak — anyone with log access
// could approve/block an invoice. Matches the token value after `token=` up to the
// next separator (& or whitespace) and replaces it.
export function redactToken(text: string): string {
  return text.replace(/(token=)[^\s&]+/gi, "$1***");
}

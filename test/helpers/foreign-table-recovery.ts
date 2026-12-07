/** Malformed table/select markup whose foreign cells must not select HTML insertion modes (#613). */
export const FOREIGN_TABLE_RECOVERY = [
  '<table><math><td><annotation-xml encoding="text/html"><select></table>',
  '<table><math><th><annotation-xml encoding="text/html"><select></table>',
  '<table><svg><td><foreignObject><select></table>',
  '<table><svg><th><foreignObject><select></table>',
  // Controls: an integration point without a foreign cell, and an ordinary HTML cell.
  '<table><math><annotation-xml encoding="text/html"><select></table>',
  '<table><tr><td><select></table>',
] as const;

// Bun's prepare() ignores the tail, toString() expands bindings, and even
// preparing a PRAGMA can change the connection. Check boundaries before prepare.
// Like sqlite3_complete, treat quoted tokens, comments and a trigger's body
// specially. A named parameter can also have a Tcl-style suffix such as $v(a;b).
// Capture significant tokens only. Adjacent quoted spans (doubled escapes)
// need not be merged: neither span can contribute a statement delimiter.
const tokens =
  /[ \t\r\n\f\v\uFEFF]+|--[^\n]*|\/\*(?!$)[\s\S]*?(?:\*\/|$)|('[^']*'|"[^"]*"|`[^`]*`|\[[^\]]*\]|[:@$#](?:[\w$\x80-\uFFFF]|::)+(?:\([^ \t\r\n\f\v)]*\))?|[\w$\x80-\uFFFF]+|.)/g;
const trigger =
  /^(?:EXPLAIN (?:QUERY PLAN )?)?CREATE (?:TEMP(?:ORARY)? )?TRIGGER$/i;

export function assertSingleStatement(sql: string): void {
  if (sql.includes('\0')) throw new SyntaxError('SQL cannot contain NUL');
  if (!sql.includes(';') && /^[ \t\r\n\f\v\uFEFF]*\w/.test(sql)) return;

  const prefix: string[] = [];
  let inTrigger = false;
  let afterSemicolon = false;
  let complete = false;
  for (const [, token] of sql.matchAll(tokens)) {
    if (token === undefined) continue;
    if (complete || (token === ';' && prefix.length === 0)) {
      throw new SyntaxError('Expected a single SQL statement');
    }
    if (token === ';') {
      afterSemicolon = true;
      complete = !inTrigger;
      continue;
    }
    if (inTrigger) {
      // CASE ... END is not a terminator: a trigger ends with "; END".
      if (afterSemicolon && /^END$/i.test(token)) inTrigger = false;
    } else if (prefix.length < 6) {
      // Longest header: EXPLAIN QUERY PLAN CREATE TEMPORARY TRIGGER.
      prefix.push(token);
      if (/^TRIGGER$/i.test(token)) inTrigger = trigger.test(prefix.join(' '));
    }
    afterSemicolon = false;
  }
  if (prefix.length === 0) throw new SyntaxError('Expected a SQL statement');
}

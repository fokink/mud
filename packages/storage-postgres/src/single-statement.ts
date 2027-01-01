function blockCommentEnd(sql: string, start: number): number {
  const delimiters = /\/\*|\*\//g;
  delimiters.lastIndex = start;
  let depth = 1;
  while (depth > 0) {
    const match = delimiters.exec(sql);
    if (!match) return sql.length; // PostgreSQL reports the unterminated comment.
    depth += match[0] === '/*' ? 1 : -1;
  }
  return delimiters.lastIndex;
}

// The extended protocol rejects multiple commands but drops empty ones. Only
// check the edges here: a single SQL-standard function body (BEGIN ATOMIC)
// can legitimately contain statement separators outside quoted strings.
export function assertNoEmptyStatements(sql: string): void {
  if (sql.includes('\0')) throw new SyntaxError('SQL cannot contain NUL');
  if (!sql.includes(';') && /^[ \t\r\n\v\f]*\w/.test(sql)) return;

  // Consume whole identifiers because a dollar sign inside one is not a
  // dollar-quote opener. Only significant tokens have a capture.
  const tokens =
    /[ \t\r\n\v\f]+|--[^\r\n]*|\/\*|(E'|[a-z_\x80-\uFFFF][\w$\x80-\uFFFF]*|\$(?:[a-z_\x80-\uFFFF][\w\x80-\uFFFF]*)?\$|.)/gis;
  let trailing: number | undefined;
  let escapeString = false;
  for (let match; (match = tokens.exec(sql));) {
    if (match[0] === '/*') {
      tokens.lastIndex = blockCommentEnd(sql, tokens.lastIndex);
      continue;
    }
    const token = match[1];
    if (token === undefined) continue;
    // A doubled quote or a newline-separated continuation of E'...' still
    // treats backslashes as escapes, even without a second E prefix.
    if (token !== "'") escapeString = token === "E'" || token === "e'";
    if (token === ';') {
      if (trailing === undefined) break; // No command before the first separator.
      trailing++;
      continue;
    }
    trailing = 0;
    if (escapeString) {
      const span = /(?:[^'\\]|\\.)*'/sy;
      span.lastIndex = tokens.lastIndex;
      if (!span.test(sql)) return; // Leave unterminated literals to the server.
      tokens.lastIndex = span.lastIndex;
    } else if (
      token === "'" ||
      token === '"' ||
      (token.startsWith('$') && token.length > 1)
    ) {
      const end = sql.indexOf(token, tokens.lastIndex);
      if (end === -1) return;
      tokens.lastIndex = end + token.length;
    }
  }
  if (trailing === undefined || trailing > 1) {
    throw new SyntaxError('Expected a single SQL statement');
  }
}

use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenKind {
    Word,
    QuotedIdent,
    Str,
    Num,
    Param,
    Punct,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Token {
    pub kind: TokenKind,
    pub start: usize,
    pub end: usize,
}

fn is_ident_start(c: u8) -> bool {
    c.is_ascii_alphabetic() || c == b'_' || c >= 0x80
}

fn is_ident_cont(c: u8) -> bool {
    is_ident_start(c) || c.is_ascii_digit() || c == b'$'
}

fn scan_quoted(b: &[u8], mut i: usize, quote: u8, backslash: bool) -> usize {
    let n = b.len();
    i += 1;
    while i < n {
        let c = b[i];
        if backslash && c == b'\\' {
            i += 2;
        } else if c == quote {
            if i + 1 < n && b[i + 1] == quote {
                i += 2;
            } else {
                return i + 1;
            }
        } else {
            i += 1;
        }
    }
    n
}

fn dollar_tag_end(b: &[u8], i: usize) -> Option<usize> {
    let mut j = i + 1;
    if j < b.len() && b[j].is_ascii_digit() {
        return None;
    }
    while j < b.len() && (is_ident_start(b[j]) || b[j].is_ascii_digit()) {
        j += 1;
    }
    (j < b.len() && b[j] == b'$').then_some(j)
}

fn find(haystack: &[u8], from: usize, needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || from >= haystack.len() {
        return None;
    }
    haystack[from..].windows(needle.len()).position(|w| w == needle).map(|p| p + from)
}

pub fn tokenize(src: &str) -> Vec<Token> {
    let b = src.as_bytes();
    let n = b.len();
    let mut out = Vec::new();
    let mut i = 0;
    while i < n {
        let c = b[i];
        match c {
            b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c => i += 1,
            b'-' if i + 1 < n && b[i + 1] == b'-' => {
                while i < n && b[i] != b'\n' && b[i] != b'\r' {
                    i += 1;
                }
            }
            b'/' if i + 1 < n && b[i + 1] == b'*' => {
                let mut depth = 1;
                i += 2;
                while i < n && depth > 0 {
                    if b[i] == b'/' && i + 1 < n && b[i + 1] == b'*' {
                        depth += 1;
                        i += 2;
                    } else if b[i] == b'*' && i + 1 < n && b[i + 1] == b'/' {
                        depth -= 1;
                        i += 2;
                    } else {
                        i += 1;
                    }
                }
            }
            b'\'' => {
                let start = i;
                i = scan_quoted(b, i, b'\'', false);
                out.push(Token { kind: TokenKind::Str, start, end: i });
            }
            b'"' => {
                let start = i;
                i = scan_quoted(b, i, b'"', false);
                out.push(Token { kind: TokenKind::QuotedIdent, start, end: i });
            }
            b'$' => {
                let start = i;
                if let Some(tag_end) = dollar_tag_end(b, i) {
                    let tag = &b[i..=tag_end];
                    i = match find(b, tag_end + 1, tag) {
                        Some(close) => close + tag.len(),
                        None => n,
                    };
                    out.push(Token { kind: TokenKind::Str, start, end: i });
                } else if i + 1 < n && b[i + 1].is_ascii_digit() {
                    i += 1;
                    while i < n && b[i].is_ascii_digit() {
                        i += 1;
                    }
                    out.push(Token { kind: TokenKind::Param, start, end: i });
                } else {
                    i += 1;
                    out.push(Token { kind: TokenKind::Punct, start, end: i });
                }
            }
            c if is_ident_start(c) => {
                let start = i;
                i += 1;
                while i < n && is_ident_cont(b[i]) {
                    i += 1;
                }
                let word = &b[start..i];
                let quote_next = i < n && b[i] == b'\'';
                if quote_next && word.len() == 1 && matches!(word[0], b'e' | b'E') {
                    i = scan_quoted(b, i, b'\'', true);
                    out.push(Token { kind: TokenKind::Str, start, end: i });
                } else if quote_next && word.len() == 1 && matches!(word[0], b'b' | b'B' | b'x' | b'X' | b'n' | b'N') {
                    i = scan_quoted(b, i, b'\'', false);
                    out.push(Token { kind: TokenKind::Str, start, end: i });
                } else if word.len() == 1
                    && matches!(word[0], b'u' | b'U')
                    && i + 1 < n
                    && b[i] == b'&'
                    && (b[i + 1] == b'\'' || b[i + 1] == b'"')
                {
                    let quote = b[i + 1];
                    i = scan_quoted(b, i + 1, quote, false);
                    let kind = if quote == b'"' { TokenKind::QuotedIdent } else { TokenKind::Str };
                    out.push(Token { kind, start, end: i });
                } else {
                    out.push(Token { kind: TokenKind::Word, start, end: i });
                }
            }
            c if c.is_ascii_digit() => {
                let start = i;
                while i < n && (b[i].is_ascii_alphanumeric() || b[i] == b'.' || b[i] == b'_') {
                    i += 1;
                }
                out.push(Token { kind: TokenKind::Num, start, end: i });
            }
            _ => {
                out.push(Token { kind: TokenKind::Punct, start: i, end: i + 1 });
                i += 1;
            }
        }
    }
    out
}

fn is_kw(src: &str, t: &Token, kw: &str) -> bool {
    t.kind == TokenKind::Word && src[t.start..t.end].eq_ignore_ascii_case(kw)
}

fn is_punct(t: &Token, c: u8, src: &str) -> bool {
    t.kind == TokenKind::Punct && src.as_bytes()[t.start] == c
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatementInfo {
    pub verb: String,
    pub cursor_eligible: bool,
    pub tx_control: bool,
    pub copy_stdio: bool,
}

pub fn classify(src: &str, tokens: &[Token]) -> StatementInfo {
    let first = tokens.iter().find(|t| !is_punct(t, b'(', src));
    let verb = match first {
        Some(t) if t.kind == TokenKind::Word => src[t.start..t.end].to_ascii_uppercase(),
        _ => String::new(),
    };

    let tx_control =
        matches!(verb.as_str(), "BEGIN" | "START" | "COMMIT" | "END" | "ROLLBACK" | "ABORT" | "SAVEPOINT" | "RELEASE");

    let copy_stdio = verb == "COPY" && tokens.iter().any(|t| is_kw(src, t, "stdin") || is_kw(src, t, "stdout"));

    let mut cursor_eligible = matches!(verb.as_str(), "SELECT" | "WITH" | "VALUES" | "TABLE");
    if cursor_eligible {
        let mut depth = 0i32;
        for (i, t) in tokens.iter().enumerate() {
            if is_punct(t, b'(', src) {
                depth += 1;
            } else if is_punct(t, b')', src) {
                depth -= 1;
            } else if t.kind == TokenKind::Word {
                let w = &src[t.start..t.end];
                let dml = ["insert", "update", "delete", "merge"].iter().any(|k| w.eq_ignore_ascii_case(k));
                let into_at_top = depth == 0 && w.eq_ignore_ascii_case("into");
                let locking = w.eq_ignore_ascii_case("for")
                    && tokens
                        .get(i + 1)
                        .is_some_and(|n| ["update", "share", "no", "key"].iter().any(|k| is_kw(src, n, k)));
                if dml || into_at_top || locking {
                    cursor_eligible = false;
                    break;
                }
            }
        }
    }

    StatementInfo { verb, cursor_eligible, tx_control, copy_stdio }
}

pub fn classify_sql(sql: &str) -> StatementInfo {
    classify(sql, &tokenize(sql))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Statement {
    pub seg_start: usize,
    pub text_start: usize,
    pub text_end: usize,
    pub term_end: usize,
    pub info: StatementInfo,
}

impl Statement {
    pub fn text<'a>(&self, src: &'a str) -> &'a str {
        &src[self.text_start..self.text_end]
    }
}

pub fn split(src: &str) -> Vec<Statement> {
    let tokens = tokenize(src);
    let mut out = Vec::new();

    let mut seg_start = 0usize;
    let mut first_tok = 0usize;
    let mut depth = 0i32;
    let mut atomic = 0i32;

    let close = |seg_start: usize, first_tok: usize, end_tok: usize, term_end: usize, out: &mut Vec<Statement>| {
        if end_tok > first_tok {
            let toks = &tokens[first_tok..end_tok];
            let bytes = src.as_bytes();
            let mut text_start = seg_start;
            while text_start < toks[0].start && bytes[text_start].is_ascii_whitespace() {
                text_start += 1;
            }
            out.push(Statement {
                seg_start,
                text_start,
                text_end: toks[toks.len() - 1].end,
                term_end,
                info: classify(src, toks),
            });
        }
    };

    for (k, t) in tokens.iter().enumerate() {
        match t.kind {
            TokenKind::Punct => {
                let c = src.as_bytes()[t.start];
                match c {
                    b'(' => depth += 1,
                    b')' => depth = (depth - 1).max(0),
                    b';' if depth == 0 && atomic == 0 => {
                        close(seg_start, first_tok, k, t.end, &mut out);
                        seg_start = t.end;
                        first_tok = k + 1;
                    }
                    _ => {}
                }
            }
            TokenKind::Word => {
                if is_kw(src, t, "begin") && tokens.get(k + 1).is_some_and(|n| is_kw(src, n, "atomic")) {
                    atomic = 1;
                } else if atomic > 0 {
                    if is_kw(src, t, "case") {
                        atomic += 1;
                    } else if is_kw(src, t, "end") {
                        atomic -= 1;
                    }
                }
            }
            _ => {}
        }
    }
    close(seg_start, first_tok, tokens.len(), src.len(), &mut out);
    out
}

pub fn statement_at(src: &str, statements: &[Statement], cursor: usize) -> Option<usize> {
    if statements.is_empty() {
        return None;
    }
    if let Some(i) = statements.iter().position(|s| cursor >= s.text_start && cursor <= s.term_end) {
        return Some(i);
    }
    let next = statements.iter().position(|s| s.text_start > cursor);
    let prev = statements.iter().rposition(|s| s.term_end < cursor);
    match (prev, next) {
        (Some(p), Some(n)) => {
            let gap = &src[statements[p].term_end..cursor.min(src.len())];
            if gap.matches('\n').count() < 2 { Some(p) } else { Some(n) }
        }
        (Some(p), None) => Some(p),
        (None, Some(n)) => Some(n),
        (None, None) => None,
    }
}

pub fn byte_to_utf16(src: &str, byte: usize) -> usize {
    let mut byte = byte.min(src.len());
    while !src.is_char_boundary(byte) {
        byte -= 1;
    }
    src[..byte].encode_utf16().count()
}

pub fn utf16_to_byte(src: &str, utf16: usize) -> usize {
    let mut units = 0;
    for (i, ch) in src.char_indices() {
        if units >= utf16 {
            return i;
        }
        units += ch.len_utf16();
    }
    src.len()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatementSpan {
    pub start: usize,
    pub end: usize,
    pub text: String,
    pub info: StatementInfo,
}

pub fn spans(src: &str) -> Vec<StatementSpan> {
    split(src)
        .iter()
        .map(|s| StatementSpan {
            start: byte_to_utf16(src, s.text_start),
            end: byte_to_utf16(src, s.text_end),
            text: s.text(src).to_string(),
            info: s.info.clone(),
        })
        .collect()
}

pub fn span_at(src: &str, cursor_utf16: usize) -> Option<StatementSpan> {
    let statements = split(src);
    let i = statement_at(src, &statements, utf16_to_byte(src, cursor_utf16))?;
    let s = &statements[i];
    Some(StatementSpan {
        start: byte_to_utf16(src, s.text_start),
        end: byte_to_utf16(src, s.text_end),
        text: s.text(src).to_string(),
        info: s.info.clone(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn texts(src: &str) -> Vec<String> {
        split(src).iter().map(|s| s.text(src).to_string()).collect()
    }

    #[test]
    fn splits_on_semicolons() {
        assert_eq!(texts("select 1; select 2;"), ["select 1", "select 2"]);
        assert_eq!(texts("select 1;\n\nselect 2"), ["select 1", "select 2"]);
    }

    #[test]
    fn ignores_empty_and_comment_only_segments() {
        assert!(texts(";;  -- hi\n ; /* x */ ").is_empty());
        assert!(texts("").is_empty());
        assert!(texts("   \n").is_empty());
        assert_eq!(texts("select 1;; ;select 2"), ["select 1", "select 2"]);
    }

    #[test]
    fn semicolons_in_strings_and_identifiers_do_not_split() {
        assert_eq!(texts("select 'a;b'; select 2"), ["select 'a;b'", "select 2"]);
        assert_eq!(texts(r#"select "a;b" from "t;"; select 2"#), [r#"select "a;b" from "t;""#, "select 2"]);
        assert_eq!(texts("select 'it''s;'; select 2"), ["select 'it''s;'", "select 2"]);
        assert_eq!(texts(r#"select "a""b;"; select 2"#), [r#"select "a""b;""#, "select 2"]);
    }

    #[test]
    fn backslash_is_literal_in_standard_strings_but_escapes_in_e_strings() {
        assert_eq!(texts(r"select 'a\'; select 2"), [r"select 'a\'", "select 2"]);
        assert_eq!(texts(r"select E'it\'s;'; select 2"), [r"select E'it\'s;'", "select 2"]);
        assert_eq!(texts(r"select e'a\\'; select 2"), [r"select e'a\\'", "select 2"]);
    }

    #[test]
    fn dollar_quoting() {
        let src = "create function f() returns int as $$ select 1; select 2; $$ language sql; select 3;";
        let t = texts(src);
        assert_eq!(t.len(), 2);
        assert!(t[0].ends_with("language sql"));
        assert_eq!(t[1], "select 3");

        let src = "do $outer$ begin perform $inner$;$inner$; end $outer$; select 2";
        assert_eq!(texts(src).len(), 2);
        let src = "select $a$ ; $b$ ; $a$; select 2";
        assert_eq!(texts(src), ["select $a$ ; $b$ ; $a$", "select 2"]);
    }

    #[test]
    fn parameters_and_dollar_in_identifiers_are_not_dollar_quotes() {
        assert_eq!(texts("select $1; select 2"), ["select $1", "select 2"]);
        assert_eq!(texts("select a$b$c; select 2"), ["select a$b$c", "select 2"]);
        assert_eq!(texts("select $1::int, $2; select 3"), ["select $1::int, $2", "select 3"]);
    }

    #[test]
    fn comments() {
        assert_eq!(texts("select 1 -- ; here\n; select 2"), ["select 1", "select 2"]);
        assert_eq!(texts("select 1 /* ; */; select 2"), ["select 1", "select 2"]);
        assert_eq!(texts("select 1 /* ; /* ; */ ; */ ; select 2"), ["select 1", "select 2"]);
        assert_eq!(texts("select 1; /* never closed ; select 2"), ["select 1"]);
    }

    #[test]
    fn leading_comments_are_part_of_the_statement() {
        let src = "-- who\n/*+ IndexScan(t) */ select 1;";
        let s = &split(src)[0];
        assert!(s.text(src).starts_with("-- who"));
        assert_eq!(s.info.verb, "SELECT");
    }

    #[test]
    fn parentheses_hold_semicolons() {
        let src =
            "create rule r as on insert to t do also (insert into a values (1); insert into b values (2)); select 1;";
        assert_eq!(texts(src).len(), 2);
    }

    #[test]
    fn begin_atomic_bodies() {
        let src = "create function f() returns int language sql begin atomic select 1; select case when true then 1 else 2 end; end; select 2;";
        let t = texts(src);
        assert_eq!(t.len(), 2, "{t:?}");
        assert!(t[0].ends_with("end"));
        assert_eq!(texts("begin; select 1; commit;"), ["begin", "select 1", "commit"]);
    }

    #[test]
    fn unicode_text_and_offsets() {
        let src = "select 'é;😀'; select 'ü'";
        let s = split(src);
        assert_eq!(s.len(), 2);
        assert_eq!(s[1].text(src), "select 'ü'");
        let emoji_byte = src.find('😀').unwrap();
        assert_eq!(
            byte_to_utf16(src, emoji_byte + 4),
            src[..emoji_byte + 4].chars().map(|c| c.len_utf16()).sum::<usize>()
        );
        for (i, _) in src.char_indices() {
            assert_eq!(utf16_to_byte(src, byte_to_utf16(src, i)), i);
        }
        let spans = spans(src);
        assert_eq!(spans[1].start, byte_to_utf16(src, s[1].text_start));
    }

    #[test]
    fn classification() {
        let info = |sql: &str| split(sql).remove(0).info;
        assert!(info("select 1").cursor_eligible);
        assert!(info("  (select 1) union (select 2)").cursor_eligible);
        assert!(info("with a as (select 1) select * from a").cursor_eligible);
        assert!(info("values (1), (2)").cursor_eligible);
        assert!(info("table foo").cursor_eligible);
        assert!(info("select substring('abc' from 1 for 2)").cursor_eligible);

        assert!(!info("insert into t values (1) returning *").cursor_eligible);
        assert!(!info("with a as (insert into t values (1) returning *) select * from a").cursor_eligible);
        assert!(!info("with a as (delete from t returning *) select * from a").cursor_eligible);
        assert!(!info("select * into t2 from t").cursor_eligible);
        assert!(!info("select * from t for update").cursor_eligible);
        assert!(!info("select * from t for no key update").cursor_eligible);
        assert!(!info("select * from t for share").cursor_eligible);
        assert!(!info("explain select 1").cursor_eligible);
        assert!(!info("show all").cursor_eligible);
        assert!(!info("create table t (a int)").cursor_eligible);

        assert_eq!(info("select 1").verb, "SELECT");
        assert_eq!(info("-- c\n insert into t values (1)").verb, "INSERT");
        assert!(info("begin").tx_control);
        assert!(info("rollback to savepoint x").tx_control);
        assert!(!info("select 1").tx_control);
        assert!(info("copy t from stdin").copy_stdio);
        assert!(info("copy (select 1) to stdout").copy_stdio);
        assert!(!info("copy t to '/tmp/x.csv'").copy_stdio);
    }

    #[test]
    fn keywords_inside_strings_do_not_affect_classification() {
        let info = split("select 'for update', \"insert\", 'into'").remove(0).info;
        assert!(info.cursor_eligible);
    }

    #[test]
    fn statement_at_cursor() {
        let src = "select 1;\nselect 2;\n\n\nselect 3";
        let st = split(src);
        let at = |c: usize| statement_at(src, &st, c);
        assert_eq!(at(0), Some(0));
        assert_eq!(at(5), Some(0));
        assert_eq!(at(9), Some(0), "right after the semicolon belongs to its statement");
        assert_eq!(at(10), Some(1));
        assert_eq!(at(src.find("2;").unwrap()), Some(1));
        let end_of_2 = src.find("select 2;").unwrap() + "select 2;".len();
        assert_eq!(at(end_of_2), Some(1));
        assert_eq!(at(end_of_2 + 1), Some(1));
        assert_eq!(at(end_of_2 + 3), Some(2));
        assert_eq!(at(src.len()), Some(2));
    }

    #[test]
    fn statement_at_in_whitespace_edges() {
        let src = "\n\n  select 1;   ";
        let st = split(src);
        assert_eq!(statement_at(src, &st, 0), Some(0), "before the first statement");
        assert_eq!(statement_at(src, &st, src.len()), Some(0), "after the last");
        assert_eq!(statement_at("   ", &split("   "), 1), None);
    }

    #[test]
    fn span_at_uses_utf16_offsets() {
        let src = "select 'é😀'; select 2";
        let span = span_at(src, src.encode_utf16().count()).unwrap();
        assert_eq!(span.text, "select 2");
        assert_eq!(span.end, src.encode_utf16().count());
        let first = span_at(src, 3).unwrap();
        assert_eq!(first.text, "select 'é😀'");
        assert_eq!(first.start, 0);
    }

    #[test]
    fn tokenizer_survives_garbage() {
        for src in ["'", "\"", "$", "$$", "$a", "/*", "--", "E'", "U&'", "\\", "é", "\u{0}", "select ((", "))"] {
            let _ = split(src);
            let _ = tokenize(src);
        }
    }
}

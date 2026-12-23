pub fn quote_literal(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 3);
    if s.contains('\\') {
        out.push('E');
    }
    out.push('\'');
    for ch in s.chars() {
        match ch {
            '\'' => out.push_str("''"),
            '\\' => out.push_str("\\\\"),
            c => out.push(c),
        }
    }
    out.push('\'');
    out
}

pub fn quote_ident_always(s: &str) -> String {
    format!("\"{}\"", s.replace('"', "\"\""))
}

pub fn is_plain_number(s: &str) -> bool {
    let b = s.as_bytes();
    if b.is_empty() || b.len() > 40 {
        return false;
    }
    let mut i = 0;
    if b[i] == b'-' {
        i += 1;
    }
    let digits_start = i;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    let int_digits = i - digits_start;
    let mut frac_digits = 0;
    if i < b.len() && b[i] == b'.' {
        i += 1;
        let f = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        frac_digits = i - f;
    }
    if int_digits + frac_digits == 0 {
        return false;
    }
    if i < b.len() && (b[i] == b'e' || b[i] == b'E') {
        i += 1;
        if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
            i += 1;
        }
        let e = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == e {
            return false;
        }
    }
    i == b.len()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn literals() {
        assert_eq!(quote_literal("abc"), "'abc'");
        assert_eq!(quote_literal("it's"), "'it''s'");
        assert_eq!(quote_literal(r"a\b"), r"E'a\\b'");
        assert_eq!(quote_literal(r"a\'b"), r"E'a\\''b'");
        assert_eq!(quote_literal(""), "''");
        assert_eq!(quote_literal("é😀"), "'é😀'");
    }

    #[test]
    fn identifiers() {
        assert_eq!(quote_ident_always("a"), "\"a\"");
        assert_eq!(quote_ident_always("we\"ird"), "\"we\"\"ird\"");
    }

    #[test]
    fn plain_numbers() {
        for ok in ["0", "42", "-3", "3.14", "-0.5", ".5", "5.", "1e9", "1.5E-3", "123456789012345678901234567890"] {
            assert!(is_plain_number(ok), "{ok}");
        }
        for bad in ["", "-", ".", "1e", "1e+", "abc", "1 2", "0x1F", "NaN", "Infinity", "1,5", "+1", "--1"] {
            assert!(!is_plain_number(bad), "{bad}");
        }
    }
}

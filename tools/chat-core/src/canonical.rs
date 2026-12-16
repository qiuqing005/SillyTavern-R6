use serde::de::{self, DeserializeSeed, MapAccess, SeqAccess, Visitor};
use serde::Deserializer;
use std::fmt;

const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const MAX_DEPTH: usize = 64;

// Accept only the spelling produced by JSON.stringify for strings and integers.
// serde_json then checks the JSON grammar, UTF-8, nesting and duplicate keys.
fn canonical_spelling(data: &[u8]) -> bool {
    let mut i = 0;
    let mut in_string = false;
    while i < data.len() {
        let c = data[i];
        if in_string {
            match c {
                b'"' => in_string = false,
                0..=0x1f => return false,
                b'\\' => {
                    i += 1;
                    match data.get(i) {
                        Some(b'"' | b'\\' | b'b' | b'f' | b'n' | b'r' | b't') => {}
                        Some(b'u') => {
                            let Some(hex) = data.get(i + 1..i + 5) else {
                                return false;
                            };
                            if hex[0] != b'0'
                                || hex[1] != b'0'
                                || !matches!(hex[2], b'0' | b'1')
                                || !matches!(hex[3], b'0'..=b'9' | b'a'..=b'f')
                            {
                                return false;
                            }
                            let value = (hex[2] - b'0') * 16
                                + if hex[3] <= b'9' {
                                    hex[3] - b'0'
                                } else {
                                    hex[3] - b'a' + 10
                                };
                            if matches!(value, 8 | 9 | 10 | 12 | 13) {
                                return false;
                            }
                            i += 4;
                        }
                        _ => return false,
                    }
                }
                _ => {}
            }
        } else {
            match c {
                b'"' => in_string = true,
                b'-' | b'0'..=b'9' => {
                    let start = i;
                    if c == b'-' {
                        i += 1;
                    }
                    let digits = i;
                    while i < data.len() && data[i].is_ascii_digit() {
                        i += 1;
                    }
                    if digits == i || (data[digits] == b'0' && (i - digits != 1 || start != digits))
                    {
                        return false;
                    }
                    // No decimal or exponent spelling is accepted.
                    if matches!(data.get(i), Some(b'.' | b'e' | b'E' | b'+')) {
                        return false;
                    }
                    continue;
                }
                b'{' | b'}' | b'[' | b']' | b':' | b',' | b't' | b'r' | b'u' | b'e' | b'f'
                | b'a' | b'l' | b's' | b'n' => {}
                _ => return false,
            }
        }
        i += 1;
    }
    !in_string
}

struct ValueSeed(usize);

impl<'de> DeserializeSeed<'de> for ValueSeed {
    type Value = ();
    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<(), D::Error> {
        if self.0 > MAX_DEPTH {
            return Err(de::Error::custom("nesting too deep"));
        }
        deserializer.deserialize_any(ValueVisitor(self.0))
    }
}

struct ValueVisitor(usize);

impl<'de> Visitor<'de> for ValueVisitor {
    type Value = ();
    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("canonical JSON")
    }
    fn visit_bool<E: de::Error>(self, _: bool) -> Result<(), E> {
        Ok(())
    }
    fn visit_unit<E: de::Error>(self) -> Result<(), E> {
        Ok(())
    }
    fn visit_str<E: de::Error>(self, _: &str) -> Result<(), E> {
        Ok(())
    }
    fn visit_string<E: de::Error>(self, _: String) -> Result<(), E> {
        Ok(())
    }
    fn visit_i64<E: de::Error>(self, n: i64) -> Result<(), E> {
        if n.unsigned_abs() <= MAX_SAFE_INTEGER {
            Ok(())
        } else {
            Err(E::custom("integer out of range"))
        }
    }
    fn visit_u64<E: de::Error>(self, n: u64) -> Result<(), E> {
        if n <= MAX_SAFE_INTEGER {
            Ok(())
        } else {
            Err(E::custom("integer out of range"))
        }
    }
    fn visit_f64<E: de::Error>(self, _: f64) -> Result<(), E> {
        Err(E::custom("float"))
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
        while seq.next_element_seed(ValueSeed(self.0 + 1))?.is_some() {}
        Ok(())
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
        // Borrow ordinary property names. Escaped keys and very large objects
        // can use the JS reader, bounding duplicate detection on untrusted data.
        let mut keys = Vec::new();
        while let Some(key) = map.next_key::<&'de str>()? {
            // Array-index properties are reordered by JavaScript. Reject all digit-only keys.
            if keys.len() >= 64
                || (!key.is_empty() && key.bytes().all(|b| b.is_ascii_digit()))
                || keys.contains(&key)
            {
                return Err(de::Error::custom("numeric or duplicate key"));
            }
            keys.push(key);
            map.next_value_seed(ValueSeed(self.0 + 1))?;
        }
        Ok(())
    }
}

pub(super) fn is_canonical(data: &[u8]) -> bool {
    if data.first() != Some(&b'{') || !canonical_spelling(data) {
        return false;
    }
    let mut deserializer = serde_json::Deserializer::from_slice(data);
    deserializer.deserialize_map(ValueVisitor(0)).is_ok() && deserializer.end().is_ok()
}

#[cfg(test)]
mod tests {
    use super::is_canonical;

    #[test]
    fn accepts_normal_records_and_escapes() {
        for line in [
            r#"{}"#,
            r#"{"user_name":"Benchmark user","character_name":"Benchmark character","chat_metadata":{"source":"synthetic"}}"#,
            r#"{"name":"角色","is_user":true,"mes":"引号 \"测试\"，路径 C:\\chat\\sample，换行\n继续叙述。","extra":{"plugin":{"nested":{"version":1,"flags":[true,false,null],"escaped":"quote \" backslash \\ newline\nend"},"tags":["插件","test"]},"api":"synthetic"}}"#,
            r#"{"s":"\u0000\u0001\u000b\u001f\b\t\n\f\r","n":-9007199254740991,"m":9007199254740991}"#,
        ] {
            assert!(is_canonical(line.as_bytes()), "{line}");
        }
    }

    #[test]
    fn rejects_uncertain_or_invalid_input() {
        for line in [
            "",
            "[]",
            "null",
            " {}",
            "{} ",
            "{}\n",
            "{\"a\": 1}",
            "{\"a\":1,}",
            r#"{"a":1,"a":2}"#,
            r#"{"a":{"x":1,"x":2}}"#,
            r#"{"1":"x"}"#,
            r#"{"01":"x"}"#,
            r#"{"x":-0}"#,
            r#"{"x":01}"#,
            r#"{"x":1.0}"#,
            r#"{"x":1e0}"#,
            r#"{"x":9007199254740992}"#,
            r#"{"x":-9007199254740992}"#,
            r#"{"x":"\/"}"#,
            r#"{"x":"\u0061"}"#,
            r#"{"x":"\u000A"}"#,
            r#"{"x":"\u000a"}"#,
            r#"{"x":"\ud800"}"#,
            r#"{"x":"\ud83d\ude00"}"#,
        ] {
            assert!(!is_canonical(line.as_bytes()), "{line}");
        }
        assert!(!is_canonical(b"{\"x\":\"\xff\"}"));
        let deep = format!("{{\"x\":{}0{}}}", "[".repeat(65), "]".repeat(65));
        assert!(!is_canonical(deep.as_bytes()));
    }
}

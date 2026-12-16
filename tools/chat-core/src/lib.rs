use std::borrow::Cow;
use std::cell::RefCell;

mod canonical;
mod card;

// The host decodes just these two slices with JSON.parse, including plugin
// properties, duplicate nested keys, large numbers and escaped surrogates.
#[derive(serde::Deserialize)]
struct World<'a> {
    #[serde(borrow)]
    name: Option<&'a serde_json::value::RawValue>,
    #[serde(borrow)]
    extensions: Option<&'a serde_json::value::RawValue>,
}

fn world_ranges(data: &[u8]) -> Option<[usize; 4]> {
    if data.trim_ascii_start().first() != Some(&b'{') {
        return None;
    }
    let world: World = serde_json::from_slice(data).ok()?;
    let range = |value: Option<&serde_json::value::RawValue>| {
        let Some(text) = value.map(|v| v.get()) else {
            return (0, 0);
        };
        (text.as_ptr() as usize - data.as_ptr() as usize, text.len())
    };
    let (a, b) = range(world.name);
    let (c, d) = range(world.extensions);
    Some([a, b, c, d])
}

// A bare CR is another line terminator in Node's readline. Defer those
// files to readline instead of treating a CR as ordinary message text.
fn line_count(data: &[u8]) -> Option<usize> {
    if memchr::memchr_iter(b'\r', data).any(|pos| data.get(pos + 1) != Some(&b'\n')) {
        return None;
    }
    let extra = usize::from(data.last()? != &b'\n');
    Some(memchr::memchr_iter(b'\n', data).count() + extra)
}

// Input is a run of compact, already serialized objects. Only the host
// validates JSON. Never treat these offsets as evidence a file is valid.
fn record_offsets(data: &[u8]) -> Option<Vec<u32>> {
    if data.first() != Some(&b'{') || data.last() != Some(&b'}') {
        return None;
    }
    let mut offsets = vec![0];
    for i in memchr::memchr_iter(b'\n', data) {
        if offsets.len() >= 131_072 || data[i - 1] != b'}' || data.get(i + 1) != Some(&b'{') {
            return None;
        }
        offsets.push((i + 1) as u32);
    }
    Some(offsets)
}

#[derive(serde::Deserialize)]
struct Message<'a> {
    #[serde(borrow, default)]
    mes: Cow<'a, str>,
}

// The caller has already tokenized and lowercased the query with JavaScript.
// Restrict the fast path to scripts whose casing is identical in both runtimes.
fn search(data: &[u8], terms: &[&str]) -> Option<(usize, bool)> {
    let text = std::str::from_utf8(data).ok()?;
    let mut pending = terms.to_vec();
    let mut count = 0;
    for line in text.lines() {
        // JS readline also treats a bare CR as a delimiter.
        if line.as_bytes().contains(&b'\r') {
            return None;
        }
        count += 1;
        if count == 1 || pending.is_empty() {
            continue;
        }
        if !line.starts_with('{') {
            return None;
        }
        let mut message = serde_json::from_str::<Message>(line).ok()?.mes;
        if !message.chars().all(|ch| {
            ch.is_ascii()
                || matches!(ch, '\u{2000}'..='\u{206f}' | '\u{3000}'..='\u{30ff}'
                | '\u{3400}'..='\u{9fff}' | '\u{ac00}'..='\u{d7a3}'
                | '\u{ff01}'..='\u{ff20}' | '\u{1f300}'..='\u{1faff}')
        }) {
            return None;
        }
        message.to_mut().make_ascii_lowercase();
        pending.retain(|term| !message.contains(term));
    }
    Some((count, pending.is_empty()))
}

// Validate each physical record before joining it. A single JSON.parse on
// the host then creates the original JS objects, including all plugin fields.
fn pack(buf: &mut [u8]) -> Option<usize> {
    let end = buf.len().checked_sub(1)?;
    let mut start = 1;
    let mut out = 1;
    buf[0] = b'[';
    while start < end {
        let stop = buf[start..end]
            .iter()
            .position(|&b| b == b'\n')
            .map_or(end, |n| start + n);
        let line = buf[start..stop].trim_ascii();
        if !line.is_empty() {
            if line.first() != Some(&b'{') {
                return None;
            }
            serde_json::from_slice::<serde::de::IgnoredAny>(line).ok()?;
            if out > 1 {
                buf[out] = b',';
                out += 1;
            }
            buf.copy_within(start..stop, out);
            out += stop - start;
            if buf[out - 1] == b'\r' {
                out -= 1;
            }
        }
        start = stop + 1;
    }
    buf[out] = b']';
    Some(out + 1)
}

// One synchronous operation per input. No filesystem, host imports or handles.
// A zero result always asks the host to use the original input.
thread_local! {
    static INPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

#[no_mangle]
pub extern "C" fn prepare_v1(len: usize) -> *mut u8 {
    INPUT.with_borrow_mut(|input| {
        // Wasm memory cannot shrink. Free the old block before growing a
        // scratch buffer whose previous contents will always be overwritten.
        if len > input.capacity() {
            *input = Vec::new();
            input.reserve_exact(len.next_power_of_two().min(8 * 1024 * 1024 + 4096));
        }
        input.resize(len, 0);
        input.as_mut_ptr()
    })
}

#[no_mangle]
pub extern "C" fn records_v1() -> usize {
    INPUT.with_borrow_mut(|input| pack(input).unwrap_or(0))
}

#[no_mangle]
pub extern "C" fn lines_v1() -> usize {
    INPUT.with_borrow(|input| line_count(input).unwrap_or(0))
}

#[no_mangle]
pub extern "C" fn index_v1() -> usize {
    write_index(false)
}

#[no_mangle]
pub extern "C" fn checked_index_v1() -> usize {
    write_index(true)
}

fn write_index(check: bool) -> usize {
    INPUT.with_borrow_mut(|input| {
        let Some(mut offsets) = record_offsets(input) else {
            return 0;
        };
        if offsets.len() * 4 > input.len() {
            return 0;
        }
        if check {
            // The high bit marks a line for authoritative JS parsing. Never
            // skip a malformed old message just because the tail is valid.
            for i in 0..offsets.len() {
                let end = offsets.get(i + 1).map_or(input.len(), |n| *n as usize - 1);
                if !canonical::is_canonical(&input[offsets[i] as usize..end]) {
                    offsets[i] |= 1 << 31;
                }
            }
        }
        for (chunk, offset) in input.chunks_exact_mut(4).zip(&offsets) {
            chunk.copy_from_slice(&offset.to_le_bytes());
        }
        offsets.len()
    })
}

// Reuse the beginning of the scratch buffer for little-endian offset/length
// pairs. The original bytes stay in Node; no borrowed view escapes the call.
fn return_ranges<const N: usize>(extract: impl FnOnce(&[u8]) -> Option<[usize; N]>) -> usize {
    INPUT.with_borrow_mut(|input| {
        if input.len() < N * 4 {
            return 0;
        }
        let Some(values) = extract(input) else {
            return 0;
        };
        for (slot, value) in input.chunks_exact_mut(4).zip(values) {
            slot.copy_from_slice(&(value as u32).to_le_bytes());
        }
        N
    })
}

#[no_mangle]
pub extern "C" fn card_v1() -> usize {
    return_ranges(|data| card::metadata(data).map(|(start, len)| [start, len]))
}

#[no_mangle]
pub extern "C" fn world_v1() -> usize {
    return_ranges(world_ranges)
}

#[no_mangle]
pub extern "C" fn search_v1(query_len: usize) -> usize {
    INPUT.with_borrow(|input| {
        let Some((query, data)) = input.split_at_checked(query_len) else {
            return 0;
        };
        let Ok(terms) = serde_json::from_slice::<Vec<String>>(query) else {
            return 0;
        };
        let terms: Vec<_> = terms.iter().map(String::as_str).collect();
        match search(data, &terms) {
            Some((count, found)) => (count << 1) | usize::from(found),
            None => 0,
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn index_uses_byte_offsets_and_ignores_escaped_newlines() {
        let first = r#"{"mes":"中文\nquote\""}"#;
        let input = format!("{first}\n{{}}\n{{\"mes\":\"last\"}}");
        let offsets = record_offsets(input.as_bytes()).unwrap();
        assert_eq!(offsets, [0, first.len() as u32 + 1, first.len() as u32 + 4]);
        assert_eq!(record_offsets(b"{}\n\n{}"), None);
        assert_eq!(record_offsets(b"{}\r\n{}"), None);
        assert_eq!(record_offsets(b"{}\n"), None);
        assert_eq!(record_offsets(b""), None);
    }

    #[test]
    fn counts_physical_lines_without_inventing_a_trailing_record() {
        assert_eq!(line_count(b""), None);
        assert_eq!(line_count(b"\n"), Some(1));
        assert_eq!(line_count(b"\n\r\nabc\r\n"), Some(3));
        assert_eq!(line_count(b"a\r\nb\nc"), Some(3));
        assert_eq!(line_count(b"a\rb\nc"), None);
        assert_eq!(line_count(b"a\r"), None);
    }

    #[test]
    fn world_only_returns_top_level_fields_as_original_json() {
        let text = r#"{"entries":[{"name":"skip"}],"\u006eame":"A","extensions":{"x":9007199254740993,"y":"\ud800"}}"#;
        let [a, b, c, d] = world_ranges(text.as_bytes()).unwrap();
        assert_eq!(&text[a..a + b], r#""A""#);
        assert_eq!(&text[c..c + d], r#"{"x":9007199254740993,"y":"\ud800"}"#);
        assert_eq!(world_ranges(br#"{"entries":{}}"#), Some([0; 4]));
        for invalid in [
            r#"["wrong"]"#,
            r#"{"name":"a","name":"b"}"#,
            r#"{"name":"a","entries":[1,]}"#,
            r#"{"name":"a","entries":{"x":1e}}"#,
            r#"{"name":"a"}{}"#,
        ] {
            assert!(world_ranges(invalid.as_bytes()).is_none());
        }
    }

    #[test]
    fn search_only_looks_at_the_message_and_combines_terms_across_records() {
        let data = b"{\"mes\":\"ignore\"}\r\n{\"mes\":\"Fir\\u0073t\",\"extra\":{\"mes\":\"ignore\"}}\n{\"mes\":\"Second\"}\n";
        let result = search(data, &["first", "second"]).unwrap();
        assert_eq!(result, (3, true));
        assert_eq!(search(data, &["ignore"]), Some((3, false)));
        assert_eq!(search(data, &["firstsecond"]), Some((3, false)));
    }

    #[test]
    fn unusual_records_defer_to_the_compatibility_reader() {
        for record in [
            r#"{"mes":45}"#,
            r#"{"mes":"\ud800"}"#,
            r#"{"mes":"one","mes":"two"}"#,
            r#"{"mes":"ΟΣ"}"#,
            r#"{"mes":"unclosed"#,
            "one\rtwo",
        ] {
            assert_eq!(
                search(format!("{{}}\n{record}").as_bytes(), &["missing"]),
                None
            );
        }
    }

    #[test]
    fn pack_preserves_raw_properties_and_rejects_broken_line_boundaries() {
        let mut data = b" {\"mes\":\"\\ud800\",\"unknown\":9007199254740993}\r\n{}\n ".to_vec();
        let n = pack(&mut data).unwrap();
        assert_eq!(
            &data[..n],
            br#"[{"mes":"\ud800","unknown":9007199254740993},{}]"#
        );
        for input in ["{},{}", "{\"a\":[{}\n{}]},{}", "42", "[]", "{\"x\":"] {
            assert!(pack(&mut format!(" {input} ").into_bytes()).is_none());
        }
    }
}

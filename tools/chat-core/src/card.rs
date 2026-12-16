const PNG_SIGNATURE: &[u8; 8] = b"\x89PNG\r\n\x1a\n";

const fn crc_table() -> [u32; 256] {
    let mut table = [0; 256];
    let mut n = 0;
    while n < 256 {
        let mut crc = n as u32;
        let mut bit = 0;
        while bit < 8 {
            crc = (crc >> 1) ^ (0xedb8_8320 & (0u32.wrapping_sub(crc & 1)));
            bit += 1;
        }
        table[n] = crc;
        n += 1;
    }
    table
}

const CRC_TABLE: [u32; 256] = crc_table();

fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = !0u32;
    for &byte in bytes {
        crc = CRC_TABLE[((crc as u8) ^ byte) as usize] ^ (crc >> 8);
    }
    !crc
}

// Keep malformed or nonstandard Base64 on the existing JavaScript path.
fn plain_base64(text: &[u8]) -> bool {
    if text.is_empty() || !text.len().is_multiple_of(4) {
        return false;
    }
    let mut padding = 0;
    for &byte in text {
        if byte == b'=' {
            padding += 1;
            if padding > 2 {
                return false;
            }
        } else if padding != 0 || !byte.is_ascii_alphanumeric() && byte != b'+' && byte != b'/' {
            return false;
        }
    }
    true
}

// Return a range into the original image only when JS can safely consume it.
pub(super) fn metadata(image: &[u8]) -> Option<(usize, usize)> {
    if !image.starts_with(PNG_SIGNATURE) {
        return None;
    }
    let mut pos = PNG_SIGNATURE.len();
    let mut first = true;
    let mut chara = None;
    let mut ccv3 = None;
    loop {
        let header = image.get(pos..pos.checked_add(8)?)?;
        let length = u32::from_be_bytes(header[..4].try_into().ok()?) as usize;
        let kind = &header[4..8];
        if first && kind != b"IHDR" {
            return None;
        }
        first = false;
        let data_start = pos.checked_add(8)?;
        let data_end = data_start.checked_add(length)?;
        let chunk_end = data_end.checked_add(4)?;
        let chunk = image.get(pos..chunk_end)?;
        if kind == b"IEND" {
            if length != 0 {
                return None;
            }
            let (start, len) = ccv3.or(chara)?;
            return plain_base64(image.get(start..start + len)?).then_some((start, len));
        }
        let expected = u32::from_be_bytes(chunk[chunk.len() - 4..].try_into().ok()?);
        if crc32(&chunk[4..chunk.len() - 4]) != expected {
            return None;
        }
        if kind == b"tEXt" {
            let data = image.get(data_start..data_end)?;
            let separator = data.iter().position(|&byte| byte == 0)?;
            let text = &data[separator + 1..];
            if text.contains(&0) {
                return None;
            }
            let candidate = (data_start + separator + 1, text.len());
            if ccv3.is_none() && data[..separator].eq_ignore_ascii_case(b"ccv3") {
                ccv3 = Some(candidate);
            } else if chara.is_none() && data[..separator].eq_ignore_ascii_case(b"chara") {
                chara = Some(candidate);
            }
        }
        pos = chunk_end;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chunk(kind: &[u8; 4], data: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&(data.len() as u32).to_be_bytes());
        out.extend_from_slice(kind);
        out.extend_from_slice(data);
        out.extend_from_slice(&crc32(&out[4..]).to_be_bytes());
        out
    }

    fn image(chunks: &[(&[u8; 4], &[u8])]) -> Vec<u8> {
        let mut image = PNG_SIGNATURE.to_vec();
        image.extend(chunk(b"IHDR", &[0; 13]));
        for &(kind, data) in chunks {
            image.extend(chunk(kind, data));
        }
        image.extend(chunk(b"IEND", &[]));
        image
    }

    fn selected(image: &[u8]) -> Option<&[u8]> {
        let (start, len) = metadata(image)?;
        image.get(start..start + len)
    }

    #[test]
    fn crc_matches_standard_vector() {
        assert_eq!(crc32(b"123456789"), 0xcbf4_3926);
    }

    #[test]
    fn selects_first_v3_over_first_v2_case_insensitively() {
        let png = image(&[
            (b"tEXt", b"ChArA\0djI="),
            (b"tEXt", b"CCV3\0djM="),
            (b"tEXt", b"ccv3\0bGF0ZQ=="),
        ]);
        assert_eq!(selected(&png), Some(&b"djM="[..]));
        let png = image(&[(b"tEXt", b"chara\0Zmlyc3Q="), (b"tEXt", b"CHARA\0bGF0ZQ==")]);
        assert_eq!(selected(&png), Some(&b"Zmlyc3Q="[..]));
    }

    #[test]
    fn validates_later_chunks_and_all_text() {
        let mut png = image(&[(b"tEXt", b"chara\0eA=="), (b"tEXt", b"other\0valid")]);
        let second = png.windows(4).rposition(|part| part == b"tEXt").unwrap();
        png[second + 4] ^= 1;
        assert_eq!(metadata(&png), None);
        let png = image(&[
            (b"tEXt", b"chara\0eA=="),
            (b"tEXt", b"other\0invalid\0text"),
        ]);
        assert_eq!(metadata(&png), None);
        let png = image(&[(b"tEXt", b"chara\0eA=="), (b"tEXt", b"no separator")]);
        assert_eq!(metadata(&png), None);
    }

    #[test]
    fn rejects_uncertain_candidates_without_falling_through() {
        for value in [
            &b"ccv3\0not base64"[..],
            &b"ccv3\0"[..],
            &b"ccv3\0eA"[..],
            &b"ccv3\0=eA="[..],
            &b"ccv3\0eA==="[..],
        ] {
            let png = image(&[
                (b"tEXt", b"chara\0eA=="),
                (b"tEXt", value),
                (b"tEXt", b"ccv3\0eQ=="),
            ]);
            assert_eq!(metadata(&png), None);
        }
    }

    #[test]
    fn rejects_truncated_and_corrupted_images() {
        let png = image(&[(b"tEXt", b"chara\0eA==")]);
        for end in 0..png.len() {
            assert_eq!(metadata(&png[..end]), None, "length {end}");
        }
        let mut bad = png.clone();
        bad[12] = b'X';
        assert_eq!(metadata(&bad), None);
        let mut bad = png.clone();
        bad[8..12].copy_from_slice(&u32::MAX.to_be_bytes());
        assert_eq!(metadata(&bad), None);
        let mut bad = png.clone();
        bad[16] ^= 1;
        assert_eq!(metadata(&bad), None);
    }

    #[test]
    fn iend_crc_and_trailing_data_match_extractor_behavior() {
        let mut png = image(&[(b"tEXt", b"chara\0eA==")]);
        *png.last_mut().unwrap() ^= 1;
        png.extend_from_slice(b"ignored");
        assert_eq!(selected(&png), Some(&b"eA=="[..]));
    }
}

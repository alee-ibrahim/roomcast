//! Annex-B helpers for the encoder output.

/// NAL unit types present in an Annex-B access unit.
pub fn nal_types(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut i = 0;
    while i + 3 <= data.len() {
        let start = if data[i..].starts_with(&[0, 0, 1]) {
            Some(i + 3)
        } else if data[i..].starts_with(&[0, 0, 0, 1]) {
            Some(i + 4)
        } else {
            None
        };
        match start {
            Some(s) if s < data.len() => {
                out.push(data[s] & 0x1f);
                i = s;
            }
            _ => i += 1,
        }
    }
    out
}

pub fn has_sps(data: &[u8]) -> bool {
    nal_types(data).contains(&7)
}

pub fn is_idr(data: &[u8]) -> bool {
    nal_types(data).contains(&5)
}

/// Converts an avcC/length-prefixed or raw SPS/PPS sequence header (MF_MT_MPEG_SEQUENCE_HEADER) into Annex B.
/// Media Foundation encoders usually already give Annex B; this only adds start codes when they are missing.
pub fn sequence_header_annex_b(header: &[u8]) -> Vec<u8> {
    if header.starts_with(&[0, 0, 0, 1]) || header.starts_with(&[0, 0, 1]) {
        return header.to_vec();
    }
    let mut out = Vec::new();
    let mut i = 0;
    while i + 2 <= header.len() {
        let len = u16::from_be_bytes([header[i], header[i + 1]]) as usize;
        i += 2;
        if i + len > header.len() {
            break;
        }
        out.extend_from_slice(&[0, 0, 0, 1]);
        out.extend_from_slice(&header[i..i + len]);
        i += len;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_nal_types() {
        let au = [0, 0, 0, 1, 0x67, 1, 2, 0, 0, 0, 1, 0x68, 3, 0, 0, 1, 0x65, 9, 9];
        assert_eq!(nal_types(&au), vec![7, 8, 5]);
        assert!(has_sps(&au));
        assert!(is_idr(&au));
        assert!(!is_idr(&[0, 0, 1, 0x41, 1]));
    }

    #[test]
    fn converts_length_prefixed_headers() {
        let h = [0, 2, 0x67, 1, 0, 1, 0x68];
        assert_eq!(sequence_header_annex_b(&h), vec![0, 0, 0, 1, 0x67, 1, 0, 0, 0, 1, 0x68]);
    }
}

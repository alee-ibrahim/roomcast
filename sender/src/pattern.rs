//! Measurement barcode: same layout as apps/web/src/lib/barcode.ts (keep them in sync).
//!
//! Strip x in [0, 0.5*W), y in [0.955*H, 0.995*H) of the captured area, 52 equal cells:
//! [white][black] 40-bit timestamp ms (MSB first) + 8-bit checksum [black][white]; white = 1.

pub const CELLS: usize = 52;
pub const STRIP_X0: f64 = 0.0;
pub const STRIP_X1: f64 = 0.5;
pub const STRIP_Y0: f64 = 0.955;
pub const STRIP_Y1: f64 = 0.995;

pub fn checksum(ts: u64) -> u8 {
    let mut sum: u32 = 0;
    let mut v = ts;
    for _ in 0..5 {
        sum += (v & 0xff) as u32;
        v >>= 8;
    }
    (sum % 256) as u8
}

pub fn encode(timestamp_ms: u64) -> [bool; CELLS] {
    let ts = timestamp_ms & ((1u64 << 40) - 1);
    let mut cells = [false; CELLS];
    cells[0] = true;
    cells[1] = false;
    for i in 0..40 {
        cells[2 + i] = (ts >> (39 - i)) & 1 == 1;
    }
    let sum = checksum(ts);
    for i in 0..8 {
        cells[42 + i] = (sum >> (7 - i)) & 1 == 1;
    }
    cells[50] = false;
    cells[51] = true;
    cells
}

pub fn decode(cells: &[bool; CELLS]) -> Option<u64> {
    if !cells[0] || cells[1] || cells[50] || !cells[51] {
        return None;
    }
    let mut ts = 0u64;
    for c in &cells[2..42] {
        ts = (ts << 1) | u64::from(*c);
    }
    let mut sum = 0u8;
    for c in &cells[42..50] {
        sum = (sum << 1) | u8::from(*c);
    }
    (checksum(ts) == sum).then_some(ts)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip() {
        for ts in [0u64, 1, 1_765_000_000_123, (1 << 40) - 1] {
            assert_eq!(decode(&encode(ts)), Some(ts & ((1 << 40) - 1)));
        }
    }

    #[test]
    fn matches_the_web_layout() {
        // Same vector as apps/web/src/lib/barcode.test.ts expectations: guards and checksum position.
        let c = encode(1_765_000_000_999);
        assert!(c[0] && !c[1] && !c[50] && c[51]);
        let mut flipped = c;
        flipped[10] = !flipped[10];
        assert_eq!(decode(&flipped), None);
    }
}

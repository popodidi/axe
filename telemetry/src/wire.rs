//! Protobuf's bytes, as far as `events.proto` needs them: varints, 32- and
//! 64-bit values and length-prefixed fields.

const VARINT: u32 = 0;
const FIXED64: u32 = 1;
const BYTES: u32 = 2;
const FIXED32: u32 = 5;

pub fn put_varint(out: &mut Vec<u8>, mut v: u64) {
    while v >= 0x80 {
        out.push(v as u8 | 0x80);
        v >>= 7;
    }
    out.push(v as u8);
}

/// A field with its default value is not written, as protobuf wants it.
pub fn put_number(out: &mut Vec<u8>, field: u32, v: u64) {
    if v != 0 {
        put_varint(out, u64::from(field << 3 | VARINT));
        put_varint(out, v);
    }
}

pub fn put_float(out: &mut Vec<u8>, field: u32, v: f32) {
    if v != 0.0 {
        put_varint(out, u64::from(field << 3 | FIXED32));
        out.extend(v.to_le_bytes());
    }
}

pub fn put_bytes(out: &mut Vec<u8>, field: u32, v: &[u8]) {
    put_varint(out, u64::from(field << 3 | BYTES));
    put_varint(out, v.len() as u64);
    out.extend(v);
}

/// A field as it was read.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Raw<'a> {
    Number(u64),
    Float(f32),
    Fixed(u64),
    Bytes(&'a [u8]),
}

/// The fields of one message. An item is `None` where the bytes make no
/// sense, and is then the last one.
pub struct Fields<'a>(pub &'a [u8]);

impl<'a> Fields<'a> {
    fn take(&mut self, n: usize) -> Option<&'a [u8]> {
        let (head, rest) = self.0.split_at_checked(n)?;
        self.0 = rest;
        Some(head)
    }

    fn varint(&mut self) -> Option<u64> {
        let mut v = 0u64;
        for shift in (0..64).step_by(7) {
            let b = self.take(1)?[0];
            v |= u64::from(b & 0x7f) << shift;
            if b < 0x80 {
                return Some(v);
            }
        }
        None
    }

    fn field(&mut self) -> Option<(u32, Raw<'a>)> {
        let key = u32::try_from(self.varint()?).ok()?;
        let raw = match key & 7 {
            VARINT => Raw::Number(self.varint()?),
            FIXED64 => Raw::Fixed(u64::from_le_bytes(self.take(8)?.try_into().ok()?)),
            FIXED32 => Raw::Float(f32::from_le_bytes(self.take(4)?.try_into().ok()?)),
            BYTES => {
                let n = usize::try_from(self.varint()?).ok()?;
                Raw::Bytes(self.take(n)?)
            }
            _ => return None,
        };
        (key >> 3 != 0).then_some((key >> 3, raw))
    }
}

impl<'a> Iterator for Fields<'a> {
    type Item = Option<(u32, Raw<'a>)>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.0.is_empty() {
            return None;
        }
        let f = self.field();
        if f.is_none() {
            self.0 = &[];
        }
        Some(f)
    }
}

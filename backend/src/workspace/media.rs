const MAX_EDGE: u32 = 12_000;
const MAX_PIXELS: u32 = 32_000_000;

pub(super) fn mime(ext: &str, bytes: &[u8]) -> Option<&'static str> {
    let (mime, dimensions) = match ext {
        "png" => ("image/png", png(bytes)),
        "jpg" | "jpeg" => ("image/jpeg", jpeg(bytes)),
        "gif" => ("image/gif", gif(bytes)),
        "webp" => ("image/webp", webp(bytes)),
        "pdf"
            if (bytes.starts_with(b"%PDF-1.") || bytes.starts_with(b"%PDF-2.0"))
                && bytes.trim_ascii_end().ends_with(b"%%EOF") =>
        {
            return Some("application/pdf");
        }
        _ => return None,
    };
    let (width, height) = dimensions?;
    if width == 0
        || height == 0
        || width > MAX_EDGE
        || height > MAX_EDGE
        || width.checked_mul(height)? > MAX_PIXELS
    {
        return None;
    }
    Some(mime)
}

fn png(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 45
        || !bytes.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR")
        || !bytes.ends_with(b"\0\0\0\0IEND\xaeB`\x82")
    {
        return None;
    }
    Some((
        u32::from_be_bytes(bytes[16..20].try_into().ok()?),
        u32::from_be_bytes(bytes[20..24].try_into().ok()?),
    ))
}

fn gif(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 14
        || !(bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"))
        || bytes.last() != Some(&0x3b)
    {
        return None;
    }
    Some((
        u16::from_le_bytes(bytes[6..8].try_into().ok()?).into(),
        u16::from_le_bytes(bytes[8..10].try_into().ok()?).into(),
    ))
}

fn jpeg(bytes: &[u8]) -> Option<(u32, u32)> {
    let mut segments = bytes.strip_prefix(b"\xff\xd8")?;
    if !bytes.ends_with(b"\xff\xd9") {
        return None;
    }
    while let Some(rest) = segments.strip_prefix(b"\xff") {
        segments = rest;
        if segments.first() == Some(&0xff) {
            continue;
        }
        let (&kind, rest) = segments.split_first()?;
        if matches!(kind, 0x00 | 0xd8..=0xda) {
            break;
        }
        let length = usize::from(u16::from_be_bytes(rest.get(..2)?.try_into().ok()?));
        if length < 2 {
            return None;
        }
        let segment = rest.get(..length)?;
        if matches!(kind, 0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf) {
            let height = u16::from_be_bytes(segment.get(3..5)?.try_into().ok()?);
            let width = u16::from_be_bytes(segment.get(5..7)?.try_into().ok()?);
            return Some((width.into(), height.into()));
        }
        segments = &rest[length..];
    }
    None
}

fn webp(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 20 || !bytes.starts_with(b"RIFF") || &bytes[8..12] != b"WEBP" {
        return None;
    }
    let size = u32::from_le_bytes(bytes[4..8].try_into().ok()?) as usize;
    if size != bytes.len() - 8 {
        return None;
    }
    let chunk_size = u32::from_le_bytes(bytes[16..20].try_into().ok()?) as usize;
    let chunk = bytes.get(20..)?.get(..chunk_size)?;
    match &bytes[12..16] {
        b"VP8X" if chunk.len() == 10 => Some((
            1 + u32::from_le_bytes([chunk[4], chunk[5], chunk[6], 0]),
            1 + u32::from_le_bytes([chunk[7], chunk[8], chunk[9], 0]),
        )),
        b"VP8L" if chunk.first() == Some(&0x2f) => {
            let packed = u32::from_le_bytes(chunk.get(1..5)?.try_into().ok()?);
            Some((1 + (packed & 0x3fff), 1 + ((packed >> 14) & 0x3fff)))
        }
        b"VP8 " if chunk.get(3..6)? == b"\x9d\x01\x2a" => Some((
            u32::from(u16::from_le_bytes(chunk.get(6..8)?.try_into().ok()?) & 0x3fff),
            u32::from(u16::from_le_bytes(chunk.get(8..10)?.try_into().ok()?) & 0x3fff),
        )),
        _ => None,
    }
}

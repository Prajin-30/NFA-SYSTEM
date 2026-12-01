/**
 * Pure TypeScript, non-destructive EXIF GPS metadata inspector.
 * Inspects raw JPEG (APP1 Exif) and PNG (eXIf chunk) buffers WITHOUT modifying
 * or stripping a single byte of the original uploaded image.
 *
 * Strictly honest: NEVER fabricates GPS coordinates when metadata is absent.
 */

export interface ExifGpsInspectionResult {
  has_gps: boolean;
  gps_latitude: number | null;
  gps_longitude: number | null;
  gps_status: 'verified_gps' | 'missing_gps' | 'not_applicable';
  camera_model: string | null;
  captured_at: string | null;
}

function readUInt16(buf: Buffer, offset: number, littleEndian: boolean): number {
  if (offset < 0 || offset + 2 > buf.length) return 0;
  return littleEndian ? buf.readUInt16LE(offset) : buf.readUInt16BE(offset);
}

function readUInt32(buf: Buffer, offset: number, littleEndian: boolean): number {
  if (offset < 0 || offset + 4 > buf.length) return 0;
  return littleEndian ? buf.readUInt32LE(offset) : buf.readUInt32BE(offset);
}

function readAscii(buf: Buffer, offset: number, length: number): string {
  if (offset < 0 || length <= 0 || offset + length > buf.length) return '';
  return buf
    .subarray(offset, offset + length)
    .toString('ascii')
    .replace(/\0+$/, '')
    .trim();
}

function readRational(buf: Buffer, offset: number, littleEndian: boolean): number | null {
  if (offset < 0 || offset + 8 > buf.length) return null;
  const num = readUInt32(buf, offset, littleEndian);
  const den = readUInt32(buf, offset + 4, littleEndian);
  if (den === 0) return null;
  return num / den;
}

function parseDmsTriplet(buf: Buffer, offset: number, littleEndian: boolean): number | null {
  const deg = readRational(buf, offset, littleEndian);
  const min = readRational(buf, offset + 8, littleEndian);
  const sec = readRational(buf, offset + 16, littleEndian);
  if (deg === null || min === null || sec === null) return null;
  return deg + min / 60 + sec / 3600;
}

function parseTiffExif(tiffBuf: Buffer): ExifGpsInspectionResult {
  const empty: ExifGpsInspectionResult = {
    has_gps: false,
    gps_latitude: null,
    gps_longitude: null,
    gps_status: 'missing_gps',
    camera_model: null,
    captured_at: null,
  };

  if (tiffBuf.length < 8) return empty;
  const byteOrder = tiffBuf.subarray(0, 2).toString('ascii');
  const littleEndian = byteOrder === 'II';
  if (!littleEndian && byteOrder !== 'MM') return empty;

  const magic = readUInt16(tiffBuf, 2, littleEndian);
  if (magic !== 42) return empty;

  const ifd0Offset = readUInt32(tiffBuf, 4, littleEndian);
  if (ifd0Offset < 8 || ifd0Offset + 2 > tiffBuf.length) return empty;

  let make = '';
  let model = '';
  let dateTime = '';
  let exifIfdOffset = 0;
  let gpsIfdOffset = 0;

  const numEntries = readUInt16(tiffBuf, ifd0Offset, littleEndian);
  for (let i = 0; i < numEntries; i++) {
    const entryOffset = ifd0Offset + 2 + i * 12;
    if (entryOffset + 12 > tiffBuf.length) break;

    const tag = readUInt16(tiffBuf, entryOffset, littleEndian);
    const type = readUInt16(tiffBuf, entryOffset + 2, littleEndian);
    const count = readUInt32(tiffBuf, entryOffset + 4, littleEndian);
    const valueOrOffset = readUInt32(tiffBuf, entryOffset + 8, littleEndian);

    if (tag === 0x010f && type === 2) {
      // Make
      make = count <= 4 ? readAscii(tiffBuf, entryOffset + 8, count) : readAscii(tiffBuf, valueOrOffset, count);
    } else if (tag === 0x0110 && type === 2) {
      // Model
      model = count <= 4 ? readAscii(tiffBuf, entryOffset + 8, count) : readAscii(tiffBuf, valueOrOffset, count);
    } else if (tag === 0x0132 && type === 2) {
      // DateTime
      dateTime = count <= 4 ? readAscii(tiffBuf, entryOffset + 8, count) : readAscii(tiffBuf, valueOrOffset, count);
    } else if (tag === 0x8769) {
      // ExifIFDPointer
      exifIfdOffset = valueOrOffset;
    } else if (tag === 0x8825) {
      // GPSInfoIFDPointer
      gpsIfdOffset = valueOrOffset;
    }
  }

  // Inspect ExifIFD for DateTimeOriginal (0x9003)
  if (exifIfdOffset >= 8 && exifIfdOffset + 2 <= tiffBuf.length) {
    const exifEntries = readUInt16(tiffBuf, exifIfdOffset, littleEndian);
    for (let i = 0; i < exifEntries; i++) {
      const entryOffset = exifIfdOffset + 2 + i * 12;
      if (entryOffset + 12 > tiffBuf.length) break;
      const tag = readUInt16(tiffBuf, entryOffset, littleEndian);
      const type = readUInt16(tiffBuf, entryOffset + 2, littleEndian);
      const count = readUInt32(tiffBuf, entryOffset + 4, littleEndian);
      const valueOrOffset = readUInt32(tiffBuf, entryOffset + 8, littleEndian);
      if (tag === 0x9003 && type === 2) {
        const dtOrig = count <= 4 ? readAscii(tiffBuf, entryOffset + 8, count) : readAscii(tiffBuf, valueOrOffset, count);
        if (dtOrig) dateTime = dtOrig;
      }
    }
  }

  let latRef = '';
  let lonRef = '';
  let latVal: number | null = null;
  let lonVal: number | null = null;

  // Inspect GPS IFD
  if (gpsIfdOffset >= 8 && gpsIfdOffset + 2 <= tiffBuf.length) {
    const gpsEntries = readUInt16(tiffBuf, gpsIfdOffset, littleEndian);
    for (let i = 0; i < gpsEntries; i++) {
      const entryOffset = gpsIfdOffset + 2 + i * 12;
      if (entryOffset + 12 > tiffBuf.length) break;
      const tag = readUInt16(tiffBuf, entryOffset, littleEndian);
      const type = readUInt16(tiffBuf, entryOffset + 2, littleEndian);
      const count = readUInt32(tiffBuf, entryOffset + 4, littleEndian);
      const valueOrOffset = readUInt32(tiffBuf, entryOffset + 8, littleEndian);

      if (tag === 0x0001 && type === 2) {
        // GPSLatitudeRef ('N' or 'S')
        latRef = readAscii(tiffBuf, entryOffset + 8, Math.min(count, 4)).toUpperCase();
      } else if (tag === 0x0002 && type === 5 && count >= 3) {
        // GPSLatitude (3 RATIONALs)
        latVal = parseDmsTriplet(tiffBuf, valueOrOffset, littleEndian);
      } else if (tag === 0x0003 && type === 2) {
        // GPSLongitudeRef ('E' or 'W')
        lonRef = readAscii(tiffBuf, entryOffset + 8, Math.min(count, 4)).toUpperCase();
      } else if (tag === 0x0004 && type === 5 && count >= 3) {
        // GPSLongitude (3 RATIONALs)
        lonVal = parseDmsTriplet(tiffBuf, valueOrOffset, littleEndian);
      }
    }
  }

  let finalLat: number | null = null;
  let finalLon: number | null = null;
  if (latVal !== null && lonVal !== null && Number.isFinite(latVal) && Number.isFinite(lonVal)) {
    const signedLat = latRef === 'S' ? -Math.abs(latVal) : Math.abs(latVal);
    const signedLon = lonRef === 'W' ? -Math.abs(lonVal) : Math.abs(lonVal);
    if (signedLat >= -90 && signedLat <= 90 && signedLon >= -180 && signedLon <= 180 && !(signedLat === 0 && signedLon === 0)) {
      finalLat = Number(signedLat.toFixed(6));
      finalLon = Number(signedLon.toFixed(6));
    }
  }

  const cameraCombined = [make, model].filter(Boolean).join(' ').trim();
  const hasGps = finalLat !== null && finalLon !== null;

  return {
    has_gps: hasGps,
    gps_latitude: finalLat,
    gps_longitude: finalLon,
    gps_status: hasGps ? 'verified_gps' : 'missing_gps',
    camera_model: cameraCombined || null,
    captured_at: dateTime || null,
  };
}

/**
 * Inspects an image buffer (JPEG or PNG) for genuine EXIF GPS metadata.
 * Non-destructive: reads directly from the buffer without altering any bytes.
 */
export function inspectImageGpsMetadata(buffer: Buffer, mimeType?: string): ExifGpsInspectionResult {
  const isImage =
    !mimeType ||
    mimeType.toLowerCase().startsWith('image/') ||
    (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8) ||
    (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47);

  if (!isImage) {
    return {
      has_gps: false,
      gps_latitude: null,
      gps_longitude: null,
      gps_status: 'not_applicable',
      camera_model: null,
      captured_at: null,
    };
  }

  // Case 1: JPEG (FF D8 ...) -> scan APP1 (FF E1) markers for "Exif\0\0"
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 <= buffer.length) {
      if (buffer[offset] !== 0xff) break;
      const marker = buffer[offset + 1];
      // Start of Scan (FF DA) or End of Image (FF D9) -> stop scanning headers
      if (marker === 0xda || marker === 0xd9) break;
      // Standalone markers without length
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      const segLen = buffer.readUInt16BE(offset + 2);
      if (segLen < 2 || offset + 2 + segLen > buffer.length) break;

      if (marker === 0xe1 && segLen >= 8) {
        const header = buffer.subarray(offset + 4, offset + 10).toString('ascii');
        if (header === 'Exif\0\0') {
          const tiffBuf = buffer.subarray(offset + 10, offset + 2 + segLen);
          return parseTiffExif(tiffBuf);
        }
      }
      offset += 2 + segLen;
    }
  }

  // Case 2: PNG (89 50 4E 47 0D 0A 1A 0A) -> scan chunks for 'eXIf'
  if (
    buffer.length >= 16 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    let offset = 8;
    while (offset + 12 <= buffer.length) {
      const chunkLen = buffer.readUInt32BE(offset);
      const chunkType = buffer.subarray(offset + 4, offset + 8).toString('ascii');
      if (offset + 12 + chunkLen > buffer.length) break;
      if (chunkType === 'eXIf') {
        const tiffBuf = buffer.subarray(offset + 8, offset + 8 + chunkLen);
        return parseTiffExif(tiffBuf);
      }
      if (chunkType === 'IEND') break;
      offset += 12 + chunkLen;
    }
  }

  return {
    has_gps: false,
    gps_latitude: null,
    gps_longitude: null,
    gps_status: 'missing_gps',
    camera_model: null,
    captured_at: null,
  };
}

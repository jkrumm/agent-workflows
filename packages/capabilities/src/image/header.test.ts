import { describe, expect, test } from 'bun:test'
import { displayedSize, readHeader } from './header.ts'
import {
  exifSegment,
  jpegHeaderOnly,
  pngFixture,
  webpFixture,
  withSegments,
} from '@agent-workflows/testing/image-server'

const u16 = (n: number) => [(n >> 8) & 255, n & 255]

/** An XMP APP1 segment: an APP1 that is not Exif. */
const xmp = () => {
  const body = [...new TextEncoder().encode('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta/>')]
  return [0xff, 0xe1, ...u16(2 + body.length), ...body]
}
describe('image headers', () => {
  test('only an Exif APP1 sets the orientation, and the first one wins: a following XMP APP1 does not reset it', () => {
    const base = jpegHeaderOnly(300, 200)
    expect(readHeader(withSegments(base, exifSegment(6), xmp()))?.orientation).toBe(6)
    expect(readHeader(withSegments(base, xmp(), exifSegment(8)))?.orientation).toBe(8)
    expect(readHeader(withSegments(base, exifSegment(3), exifSegment(6)))?.orientation).toBe(3)
    expect(readHeader(withSegments(base, xmp()))?.orientation).toBe(1)
  })

  test('a JPEG that claims a huge canvas is read from its header alone', () => {
    expect(readHeader(jpegHeaderOnly(60_000, 50_000))).toEqual({
      format: 'jpeg',
      width: 60_000,
      height: 50_000,
      orientation: 1,
    })
  })

  test('EXIF orientation 5-8 swaps the displayed size', () => {
    const header = readHeader(jpegHeaderOnly(300, 200, 6))
    expect(header).toMatchObject({ width: 300, height: 200, orientation: 6 })
    expect(displayedSize(header as NonNullable<typeof header>)).toEqual({ width: 200, height: 300 })
    expect(readHeader(jpegHeaderOnly(300, 200, 3))?.orientation).toBe(3)
  })

  test('a real JPEG from the encoder reads back', async () => {
    const jpeg = await new Bun.Image(pngFixture(120, 80, { kind: 'rgb' })).jpeg({ quality: 80 }).bytes()
    expect(readHeader(jpeg)).toEqual({ format: 'jpeg', width: 120, height: 80, orientation: 1 })
  })

  test('PNG and WebP', async () => {
    expect(readHeader(pngFixture(33, 17))).toEqual({ format: 'png', width: 33, height: 17, orientation: 1 })
    expect(readHeader(await webpFixture(64, 48))).toEqual({ format: 'webp', width: 64, height: 48, orientation: 1 })
    const lossy = await new Bun.Image(pngFixture(64, 48, { kind: 'rgb' })).webp({ quality: 70 }).bytes()
    expect(readHeader(lossy)).toMatchObject({ format: 'webp', width: 64, height: 48 })
  })

  test('truncated or foreign bytes have no header', () => {
    expect(readHeader(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4]))).toBeNull()
    expect(readHeader(pngFixture(8, 8).slice(0, 20))).toBeNull()
    expect(readHeader(new TextEncoder().encode('GIF89a not an image'))).toBeNull()
  })
})

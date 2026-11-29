import assert from 'node:assert/strict';

// FFprobe names full-range 8-bit 4:2:0 "yuvj420p", even for H.264.
// This is the range-tagged form of the same browser-supported chroma/depth,
// not 4:2:2, 4:4:4, or 10-bit output. Keep the reviewed master bytes intact.
export function checkEightBit420(stream){
  assert.ok(stream&&(stream.pix_fmt==='yuv420p'&&['tv',undefined,'unknown'].includes(stream.color_range)||
    stream.pix_fmt==='yuvj420p'&&stream.color_range==='pc'),
  'Expected a consistent limited/full-range 8-bit 4:2:0 video format.');
  assert.ok(stream.bits_per_raw_sample===undefined||Number(stream.bits_per_raw_sample)===8,
    'Video must remain 8-bit for the delivery player.');
}

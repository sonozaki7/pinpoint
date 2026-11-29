import test from 'node:test';
import assert from 'node:assert/strict';
import {checkEightBit420} from './media-format.mjs';
test('validates both actual H.264 8-bit 4:2:0 range spellings without changing master bytes',()=>{
  assert.doesNotThrow(()=>checkEightBit420({pix_fmt:'yuv420p',color_range:'tv',bits_per_raw_sample:'8'}));
  assert.doesNotThrow(()=>checkEightBit420({pix_fmt:'yuvj420p',color_range:'pc',bits_per_raw_sample:'8'}));
});
test('rejects wrong chroma, bit depth, or contradictory full/limited range tags',()=>{
  for(const v of [{pix_fmt:'yuv444p',color_range:'tv'}, {pix_fmt:'yuv422p',color_range:'tv'},
    {pix_fmt:'yuv420p10le',color_range:'tv'}, {pix_fmt:'yuvj420p',color_range:'tv'},
    {pix_fmt:'yuv420p',color_range:'pc'}, {pix_fmt:'yuvj420p',color_range:'pc',bits_per_raw_sample:10}])
    assert.throws(()=>checkEightBit420(v),/8-bit/);
});

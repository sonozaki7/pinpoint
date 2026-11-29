// Native simulator captures store glyph coverage in alpha, even when every
// RGB pixel is green. Composite over black before removing alpha. This is the
// standard straight-alpha display operation, not a redraw or a color grade.
// An RGB overlay preserves 8-bit glyph coverage exactly (premultiply's 8-bit
// conversion can round fully opaque green down from 255 to 254).
export const nativeDisplayOnBlack =
  'format=rgba,split[fg][bg];[bg]lutrgb=r=0:g=0:b=0,lut=a=255[black];' +
  '[black][fg]overlay=format=rgb:alpha=straight,format=rgb24';

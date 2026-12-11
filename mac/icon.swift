// Draws Tidysum's app icon (docs/assets/logo.svg on the macOS icon grid) into an .iconset folder,
// for `iconutil -c icns`. mac/build.sh runs it: swift mac/icon.swift <out>.iconset

import AppKit

func color(_ hex: UInt32, _ alpha: CGFloat = 1) -> NSColor {
  NSColor(
    srgbRed: CGFloat((hex >> 16) & 0xff) / 255, green: CGFloat((hex >> 8) & 0xff) / 255,
    blue: CGFloat(hex & 0xff) / 255, alpha: alpha)
}

/// The logo (a 32-unit square) at `pixels` pixels, inside the icon grid's 824/1024 tile.
func render(_ pixels: Int) -> Data {
  let rep = NSBitmapImageRep(
    bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels, bitsPerSample: 8,
    samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
    bytesPerRow: 0, bitsPerPixel: 0)!
  NSGraphicsContext.saveGraphicsState()
  let context = NSGraphicsContext(bitmapImageRep: rep)!
  NSGraphicsContext.current = context
  let cg = context.cgContext
  let side = CGFloat(pixels)
  let tile = side * 824 / 1024
  // SVG coordinates: y grows downward.
  cg.translateBy(x: (side - tile) / 2, y: side - (side - tile) / 2)
  cg.scaleBy(x: tile / 32, y: -tile / 32)

  color(0x1e4d3d).setFill()
  NSBezierPath(roundedRect: NSRect(x: 0, y: 0, width: 32, height: 32), xRadius: 7, yRadius: 7)
    .fill()
  color(0xd6b56d).setFill()
  let sun = NSBezierPath()
  // The upper half of a circle around (16, 17): y is flipped, so it runs from 180° to 360°.
  sun.appendArc(
    withCenter: NSPoint(x: 16, y: 17), radius: 6, startAngle: 180, endAngle: 360, clockwise: false)
  sun.close()
  sun.fill()
  for (x1, x2, y, alpha) in [(6.5, 25.5, 17.5, 1.0), (10.5, 21.5, 21.75, 0.7), (14.0, 18.0, 25.75, 0.45)]
  {
    color(0xf3efe4, alpha).setStroke()
    let line = NSBezierPath()
    line.lineWidth = 1.8
    line.lineCapStyle = .round
    line.move(to: NSPoint(x: x1, y: y))
    line.line(to: NSPoint(x: x2, y: y))
    line.stroke()
  }
  NSGraphicsContext.restoreGraphicsState()
  return rep.representation(using: .png, properties: [:])!
}

let out = CommandLine.arguments[1]
try FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true)
for size in [16, 32, 128, 256, 512] {
  try render(size).write(to: URL(fileURLWithPath: "\(out)/icon_\(size)x\(size).png"))
  try render(size * 2).write(to: URL(fileURLWithPath: "\(out)/icon_\(size)x\(size)@2x.png"))
}

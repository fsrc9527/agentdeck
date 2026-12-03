export interface Rectangle {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Electron bounds use display-independent pixels, including displays left of the primary display. */
export function fitFloatingBounds(input: Rectangle, workArea: Rectangle, snapDistance = 24): Rectangle {
  const padding = Math.min(8, workArea.width / 4, workArea.height / 4);
  const width = Math.min(input.width, workArea.width - 2 * padding);
  const height = Math.min(input.height, workArea.height - 2 * padding);
  const left = workArea.x + padding,
    right = workArea.x + workArea.width - width - padding;
  const top = workArea.y + padding,
    bottom = workArea.y + workArea.height - height - padding;
  let x = Math.max(left, Math.min(right, input.x)),
    y = Math.max(top, Math.min(bottom, input.y));
  if (Math.abs(x - left) <= snapDistance) x = left;
  else if (Math.abs(x - right) <= snapDistance) x = right;
  if (Math.abs(y - top) <= snapDistance) y = top;
  else if (Math.abs(y - bottom) <= snapDistance) y = bottom;
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}

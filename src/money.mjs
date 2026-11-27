// 金额一律以整数“分”计算，避免浮点误差。

export const sumCents = (values) => values.reduce((acc, v) => acc + v, 0);

/**
 * 部分退货时按该行退还比例减少原赞助金额，向下取整。
 * 整行退货不使用本函数，直接退回原赞助额（见 docs/sources.md）。
 */
export function proportionalFloor(originalCents, returnedLineCents, wholeLineCents) {
  if (returnedLineCents >= wholeLineCents) return originalCents;
  return Math.floor((originalCents * returnedLineCents) / wholeLineCents);
}

export const minCents = (a, b) => Math.min(a, b);

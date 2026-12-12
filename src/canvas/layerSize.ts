/**
 * 图层相关的纯字符串解析（不依赖 DOM / store，便于单测）。
 *
 * 单独成文件的原因：`layerJob.ts` 会连带引入 store / 资产 / Provider 才能执行任务，
 * 单测只需要这里的纯函数，不该被整条链路拖下水。
 */

/**
 * `<宽>x<高>` → `[宽, 高]`。
 *
 * 注意别用「图层框」的解析函数（`boxOf(size.split("x"))`）：那个要的是 **4 个数**
 * （`[left, top, right, bottom]`），尺寸串拆出来只有 2 个 —— 那样永远返回 `undefined`，
 * 模型给的底图尺寸就被静默丢掉：指定 `layer_size`（如 2K）时所有图层仍按原图尺寸画，
 * 表现为整组图层被放大、右下被裁。
 */
export function parseWxH(value: string | undefined): [number, number] | undefined {
  if (!value) return undefined;
  const match = /^\s*(\d+)\s*[x×*]\s*(\d+)\s*$/i.exec(value);
  if (!match) return undefined;
  const width = Number(match[1]);
  const height = Number(match[2]);
  return width > 0 && height > 0 ? [width, height] : undefined;
}

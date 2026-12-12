/**
 * 分辨率控件下方的说明（纯函数，便于单测）。
 *
 * 告诉用户当前模型按什么方式收尺寸，以及档位是不是「通用预设」（模型自己没声明时如实说明）。
 */

export type SizeMode = "pixels" | "standard" | "tier";

export function resolutionHint(
  sizeMode: SizeMode,
  declaredOptions: string[] | undefined,
  modelName: string | undefined,
): { text: string; warn: boolean } {
  const who = modelName ? `「${modelName}」` : "当前模型";
  switch (sizeMode) {
    case "pixels":
      return { text: `${who}使用像素尺寸，填 16 的倍数`, warn: false };
    case "standard":
      return { text: `${who}只接受固定几档尺寸，不能填任意像素`, warn: false };
    case "tier":
    default:
      if (declaredOptions && declaredOptions.length > 0) {
        return { text: `${who}只接受档位（${declaredOptions.join(" / ")}），不能填像素`, warn: false };
      }
      return {
        text: `${who}只接受档位，但模型配置里没声明具体档位，这里用的是通用预设；到「设置 → 模型」里给这个模型声明档位`,
        warn: true,
      };
  }
}

import { LocalModelsPanel } from "./models/LocalModelsPanel";

/**
 * 「本地模型」独立菜单（2026-12-11 用户要求：从原「模型设置」里拆出来，放在「技能包」之下）。
 *
 * 只管按需下载 / 删除本地推理模型（LaMa / Real-ESRGAN / BiRefNet / PP-OCRv5）；
 * 在线（云）模型的接入与启停在「在线模型」页。
 */
export function LocalModelsSection() {
  return (
    <div className="flex flex-col gap-3">
      <LocalModelsPanel />
    </div>
  );
}

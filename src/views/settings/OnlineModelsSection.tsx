import { useEffect } from "react";
import { useCatalogStore } from "../../store/catalog";
import { useCredentialsStore } from "../../store/credentials";
import { Notice } from "./shared";
import { CloudModelsPanel } from "./models/CloudModelsPanel";

/**
 * 「在线模型」：供应商标签页 → 每个供应商内再分图像 / 语言模型。
 *
 * 2026-12-11 用户要求：原来的「模型设置」拆成两个菜单 —— 本地模型单独成一个菜单（放在「技能包」之下），
 * 这一页只管**在线（云）模型**的接入与启停。
 */
export function OnlineModelsSection() {
  const errors = useCatalogStore((s) => s.errors);

  const loadKeys = useCredentialsStore((s) => s.load);
  useEffect(() => {
    void loadKeys();
  }, [loadKeys]);

  return (
    <div className="flex flex-col gap-3">
      {errors.length > 0 && (
        <Notice tone="danger">
          <ul className="flex flex-col gap-0.5">
            {errors.map((e) => (
              <li key={e}>· {e}</li>
            ))}
          </ul>
        </Notice>
      )}

      <CloudModelsPanel />
    </div>
  );
}

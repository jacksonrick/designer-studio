import {
  FolderKanban,
  Image as ImageIcon,
  Layers,
  Moon,
  Settings,
  Sparkles,
  Sun,
  Wrench,
} from "lucide-react";
import { NAV_ITEMS, useSettingsStore, type NavKey } from "../store/settings";

const NAV_ICON: Record<NavKey, typeof Layers> = {
  projects: FolderKanban,
  canvas: Layers,
  skills: Sparkles,
  assets: ImageIcon,
  toolbox: Wrench,
  settings: Settings,
};

/** 左侧栏宽度：图标在上、文字在下（照 LibTV） */
const RAIL_W = 72;
/** 顶栏高度：左上角 Logo 占位与之等高，左侧栏与顶栏才在同一条基线上连成一体 */
const TOPBAR_H = 44;

function RailButton({
  icon: Icon,
  label,
  active,
  onClick,
}: {
  icon: typeof Layers;
  label: string;
  active?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? "page" : undefined}
      title={label}
      className="flex w-[60px] flex-col items-center gap-1 rounded-[10px] py-1.5"
      style={{
        background: active ? "var(--surface-hover)" : "transparent",
        color: active ? "var(--text-primary)" : "var(--text-secondary)",
      }}
    >
      <Icon size={20} aria-hidden />
      <span className="text-[12px] leading-[16px] whitespace-nowrap">{label}</span>
    </button>
  );
}

/** 组间细分隔线（照 LibTV 左侧栏） */
function Divider() {
  return (
    <span
      className="my-1 h-px w-[32px]"
      style={{ background: "var(--border-subtle)" }}
      aria-hidden
    />
  );
}

export function Sidebar() {
  const activeNav = useSettingsStore((s) => s.activeNav);
  const setActiveNav = useSettingsStore((s) => s.setActiveNav);
  const theme = useSettingsStore((s) => s.theme);
  const setTheme = useSettingsStore((s) => s.setTheme);

  return (
    <aside
      className="flex h-full shrink-0 flex-col items-center z-50"
      style={{ width: RAIL_W, background: "var(--surface-app)" }}
      aria-label="主导航"
    >
      {/* 左上角 Logo：与顶栏同一行，栏与顶栏之间不画分隔线 —— 两者是一整块外壳 */}
      <div
        className="flex w-full shrink-0 items-center justify-center mt-4"
        style={{ height: TOPBAR_H }}
      >
        <img src="/logo.png" alt="Logo" style={{ height: 40 }} />
      </div>

      <nav className="mt-4 flex w-full flex-col items-center gap-2">
        {NAV_ITEMS.filter((item) => item.key !== "settings").map((item) => (
          <RailButton
            key={item.key}
            icon={NAV_ICON[item.key]}
            label={item.label}
            active={item.key === activeNav}
            onClick={() => setActiveNav(item.key)}
          />
        ))}
      </nav>

      <div className="mt-auto mb-2 flex w-full flex-col items-center gap-0.5">
        <Divider />
        <RailButton
          icon={theme === "dark" ? Sun : Moon}
          label={theme === "dark" ? "浅色" : "深色"}
          onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
        />

        {NAV_ITEMS.filter((item) => item.key === "settings").map((item) => (
          <RailButton
            key={item.key}
            icon={NAV_ICON[item.key]}
            label={item.label}
            active={item.key === activeNav}
            onClick={() => setActiveNav(item.key)}
          />
        ))}
      </div>
    </aside>
  );
}

import { useI18n } from "./hooks/useI18n";

// 品牌图 falv.png（200×200，透明底）：浅色和深色主题下都放在白色圆角板上，等比显示，不拉伸。
// 板子本身是 size 的正方形，图标按 2x 屏需要的像素显示，最大显示 100px 以内都保持清晰。
const SRC = "/brand/logo.png";

/** 紧凑品牌图，size 是显示边长（像素）。 */
export function BrandMark({ size = 44 }: { size?: number }) {
  const inner = Math.round(size * 0.78);
  return (
    <span className="brand-plate" style={{ width: size, height: size }}>
      <img src={SRC} alt="" width={inner} height={inner} draggable={false} />
    </span>
  );
}

/** 品牌图加产品名，用在侧栏和登录页顶部。 */
export function BrandLogo({ size = 36 }: { size?: number }) {
  const { t } = useI18n();
  return (
    <span className="brand-lockup">
      <BrandMark size={size} />
      <span className="brand-name">{t("chat2.appName")}</span>
    </span>
  );
}
